import { randomUUID } from 'node:crypto';
import type { AuditEntry, AuditLog } from './audit.js';
import { ConflictError, LimitError, NotFoundError, ProvisionError, ValidationError } from './errors.js';
import { slugify, validateName } from './naming.js';
import { provisionProject, type ProvisionDeps, type StepListener } from './provision.js';
import { vercelClient } from './providers/vercel.js';
import { resolveRegion } from './regions.js';
import type { ProjectRecord, ProjectStore } from './store.js';
import type { CreateProjectInput, CreateProjectResult } from './types.js';

export interface ServiceDeps {
  store: ProjectStore;
  audit: AuditLog;
  provision: (input: CreateProjectInput, onStep: StepListener) => Promise<CreateProjectResult>;
  /** Writes one variable into a project's Vercel settings. */
  setEnvVar: (vercelProjectId: string, key: string, value: string, secret: boolean) => Promise<void>;
  defaultRegion: string;
  /** Every new Supabase project can cost money, so the total is capped. */
  maxProjects?: number;
  maxConcurrentProvisioning?: number;
  newId?: () => string;
  now?: () => Date;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE_LENGTH = 4096;

type Meta = Pick<AuditEntry, 'projectId' | 'projectName' | 'detail'>;

export class ProjectService {
  private readonly jobs = new Set<Promise<void>>();

  constructor(private readonly deps: ServiceDeps) {}

  /** Resolves when all background provisioning has finished. For tests and graceful shutdown. */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs]);
  }

  /** Starts provisioning and returns at once. Poll with getProject. */
  async createProject(actor: string, input: CreateProjectInput): Promise<ProjectRecord> {
    let inserted: ProjectRecord | undefined;
    let record: ProjectRecord;
    try {
      record = await this.reserveProject(actor, input, (r) => (inserted = r));
    } catch (err) {
      // The record exists but was never started, because the audit entry could not be written.
      if (inserted) {
        await this.deps.store
          .update(inserted.id, { status: 'failed', error: 'Not started: the audit log could not be written.' })
          .catch(() => undefined);
      }
      throw err;
    }
    this.start(record, { name: record.name, region: record.region, framework: input.framework });
    return record;
  }

  private reserveProject(
    actor: string,
    input: CreateProjectInput,
    onInserted: (r: ProjectRecord) => void,
  ): Promise<ProjectRecord> {
    return this.audited(actor, 'create_project', {}, async () => {
      const { slug } = validateName(input.name);
      const region = resolveRegion(input.region, this.deps.defaultRegion);

      const existing = await this.deps.store.list();
      const max = this.deps.maxProjects ?? 20;
      if (existing.length >= max) {
        throw new LimitError(`Project limit reached (${max}). Remove one before creating another.`);
      }
      const maxParallel = this.deps.maxConcurrentProvisioning ?? 2;
      if (existing.filter((p) => p.status === 'provisioning').length >= maxParallel) {
        throw new LimitError(`${maxParallel} projects are already being set up. Wait for one to finish.`);
      }

      const now = (this.deps.now ?? (() => new Date()))().toISOString();
      const record: ProjectRecord = {
        id: (this.deps.newId ?? randomUUID)(),
        name: slug,
        region,
        status: 'provisioning',
        completedSteps: [],
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
      };
      await this.deps.store.insert(record);
      onInserted(record);
      return record;
    }, (r) => ({ projectId: r.id, projectName: r.name }));
  }

  async listProjects(actor: string): Promise<ProjectRecord[]> {
    return this.audited(actor, 'list_projects', {}, () => this.deps.store.list());
  }

  /** Finds a project by id or by name (any spelling that slugifies to the same name). */
  async getProject(actor: string, ref: string): Promise<ProjectRecord> {
    return this.audited(actor, 'get_project_status', { detail: `ref=${ref.slice(0, 60)}` }, () => this.find(ref), (r) => ({
      projectId: r.id,
      projectName: r.name,
    }));
  }

  /** Adds or replaces one environment variable on a ready project. The value is never logged or echoed. */
  async addEnvVariable(
    actor: string,
    input: { project: string; key: string; value: string; secret: boolean },
  ): Promise<{ project: string; key: string; secret: boolean }> {
    return this.audited(actor, 'add_env_variable', { detail: `key=${input.key.slice(0, 64)} secret=${input.secret}` }, async () => {
      if (!ENV_KEY.test(input.key)) {
        throw new ValidationError('Variable names may use letters, digits and underscores, and must not start with a digit.');
      }
      if (input.value.length === 0 || input.value.length > MAX_VALUE_LENGTH) {
        throw new ValidationError(`Variable values must be 1 to ${MAX_VALUE_LENGTH} characters.`);
      }
      const record = await this.find(input.project);
      if (record.status !== 'ready' || !record.result) {
        throw new ConflictError(`Project "${record.name}" is ${record.status}, not ready. Variables can only be added to ready projects.`);
      }
      if (record.result.envVarNames.includes(input.key)) {
        throw new ConflictError(`${input.key} is managed by the setup tool and cannot be overwritten here.`);
      }
      await this.deps.setEnvVar(record.result.vercel.projectId, input.key, input.value, input.secret);
      return { record, out: { project: record.name, key: input.key, secret: input.secret } };
    }, ({ record }) => ({ projectId: record.id, projectName: record.name }), ({ out }) => out);
  }

  // --- internals ---

  private async find(ref: string): Promise<ProjectRecord> {
    const byId = await this.deps.store.findById(ref);
    const record = byId ?? (await this.deps.store.findByName(slugify(ref)));
    if (!record) throw new NotFoundError(`No project found for "${ref.slice(0, 60)}".`);
    return record;
  }

  private start(record: ProjectRecord, input: CreateProjectInput): void {
    const { store, audit } = this.deps;
    const touch = () => (this.deps.now ?? (() => new Date()))().toISOString();

    const job = (async () => {
      try {
        const result = await this.deps.provision(input, async (event) => {
          if (event.status === 'started') {
            await store.update(record.id, { currentStep: event.step, updatedAt: touch() });
          } else if (event.status === 'done') {
            const current = await store.findById(record.id);
            await store.update(record.id, {
              completedSteps: [...(current?.completedSteps ?? []), event.step],
              currentStep: undefined,
              updatedAt: touch(),
            });
          }
        });
        await store.update(record.id, { status: 'ready', result, currentStep: undefined, updatedAt: touch() });
        await this.safeAudit({ actor: record.createdBy, action: 'provision', outcome: 'ok', projectId: record.id, projectName: record.name });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await store
          .update(record.id, {
            status: 'failed',
            error: message,
            failedStep: err instanceof ProvisionError ? err.step : undefined,
            partial: err instanceof ProvisionError ? err.partial : undefined,
            currentStep: undefined,
            updatedAt: touch(),
          })
          .catch(() => undefined);
        await this.safeAudit({
          actor: record.createdBy,
          action: 'provision',
          outcome: 'error',
          projectId: record.id,
          projectName: record.name,
          detail: message.slice(0, 300),
        });
      }
    })();

    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job));
  }

  private async safeAudit(entry: Omit<AuditEntry, 'at'>): Promise<void> {
    try {
      await this.deps.audit.record({ at: (this.deps.now ?? (() => new Date()))().toISOString(), ...entry });
    } catch {
      // The original outcome matters more than a failed log write here.
    }
  }

  /**
   * Runs `fn` and writes one audit entry for it. A failed audit write fails the
   * action when it succeeded, so nothing happens unrecorded.
   */
  private async audited<T, R = T>(
    actor: string,
    action: AuditEntry['action'],
    meta: Meta,
    fn: () => Promise<T>,
    metaFrom?: (value: T) => Meta,
    pick?: (value: T) => R,
  ): Promise<R> {
    const at = () => (this.deps.now ?? (() => new Date()))().toISOString();
    let value: T;
    try {
      value = await fn();
    } catch (err) {
      await this.safeAudit({ actor, action, outcome: 'error', ...meta, detail: [meta.detail, err instanceof Error ? err.message : String(err)].filter(Boolean).join(' | ').slice(0, 300) });
      throw err;
    }
    await this.deps.audit.record({ at: at(), actor, action, outcome: 'ok', ...meta, ...(metaFrom ? metaFrom(value) : {}) });
    return (pick ? pick(value) : value) as R;
  }
}

/** Wires the service to the real worker. */
export function createProjectService(args: {
  provisionDeps: ProvisionDeps;
  store: ProjectStore;
  audit: AuditLog;
  maxProjects?: number;
  maxConcurrentProvisioning?: number;
}): ProjectService {
  const { provisionDeps } = args;
  return new ProjectService({
    store: args.store,
    audit: args.audit,
    defaultRegion: provisionDeps.config.defaultRegion,
    maxProjects: args.maxProjects,
    maxConcurrentProvisioning: args.maxConcurrentProvisioning,
    provision: (input, onStep) => provisionProject(provisionDeps, input, onStep),
    setEnvVar: (projectId, key, value, secret) =>
      provisionDeps.tokens.withToken('vercel', (token) =>
        vercelClient(provisionDeps.fetch, token, provisionDeps.config.vercel.teamId).setEnv(projectId, [
          { key, value, secret },
        ]),
      ),
  });
}
