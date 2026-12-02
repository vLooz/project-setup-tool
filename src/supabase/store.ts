import { ConflictError, NotFoundError } from '../errors.js';
import type { ProjectPatch, ProjectRecord, ProjectStore } from '../store.js';
import { PostgrestClient, UUID_RE, isUniqueViolation } from './postgrest.js';

interface Row {
  id: string;
  name: string;
  region: string;
  status: ProjectRecord['status'];
  current_step: string | null;
  completed_steps: string[];
  result: ProjectRecord['result'] | null;
  failed_step: string | null;
  error: string | null;
  partial: ProjectRecord['partial'] | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const iso = (s: string) => new Date(s).toISOString();

function fromRow(r: Row): ProjectRecord {
  const rec: ProjectRecord = {
    id: r.id,
    name: r.name,
    region: r.region,
    status: r.status,
    completedSteps: (r.completed_steps ?? []) as ProjectRecord['completedSteps'],
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
  if (r.current_step) rec.currentStep = r.current_step as ProjectRecord['currentStep'];
  if (r.result) rec.result = r.result;
  if (r.failed_step) rec.failedStep = r.failed_step as ProjectRecord['failedStep'];
  if (r.error) rec.error = r.error;
  if (r.partial) rec.partial = r.partial;
  return rec;
}

const orNull = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

function insertRow(r: ProjectRecord): Row {
  return {
    id: r.id,
    name: r.name,
    region: r.region,
    status: r.status,
    current_step: orNull(r.currentStep),
    completed_steps: r.completedSteps,
    result: orNull(r.result),
    failed_step: orNull(r.failedStep),
    error: orNull(r.error),
    partial: orNull(r.partial),
    created_by: r.createdBy,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

/** A key present in the patch with value undefined means "clear it", so it becomes null. */
function patchRow(p: ProjectPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const map: Array<[keyof ProjectPatch, string]> = [
    ['region', 'region'],
    ['status', 'status'],
    ['currentStep', 'current_step'],
    ['completedSteps', 'completed_steps'],
    ['result', 'result'],
    ['failedStep', 'failed_step'],
    ['error', 'error'],
    ['partial', 'partial'],
    ['updatedAt', 'updated_at'],
  ];
  for (const [key, column] of map) {
    if (key in p) out[column] = orNull(p[key]);
  }
  return out;
}

export class SupabaseProjectStore implements ProjectStore {
  constructor(private readonly db: PostgrestClient) {}

  async insert(record: ProjectRecord): Promise<void> {
    try {
      await this.db.call('POST', '/rest/v1/projects', { body: insertRow(record), prefer: 'return=minimal' });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError(`A project named "${record.name}" already exists.`);
      throw err;
    }
  }

  async update(id: string, patch: ProjectPatch): Promise<ProjectRecord> {
    if (!UUID_RE.test(id)) throw new NotFoundError(`No project with id ${id}.`);
    const body = patchRow(patch);
    if (Object.keys(body).length === 0) {
      const current = await this.findById(id);
      if (!current) throw new NotFoundError(`No project with id ${id}.`);
      return current;
    }
    const { data } = await this.db.call<Row[]>('PATCH', '/rest/v1/projects', {
      query: { id: `eq.${id}` },
      body,
      prefer: 'return=representation',
    });
    const row = data?.[0];
    if (!row) throw new NotFoundError(`No project with id ${id}.`);
    return fromRow(row);
  }

  async findById(id: string): Promise<ProjectRecord | undefined> {
    // Callers pass arbitrary references ("My App"); a non-UUID cannot match and would make Postgres error.
    if (!UUID_RE.test(id)) return undefined;
    return this.one({ id: `eq.${id}` });
  }

  findByName(name: string): Promise<ProjectRecord | undefined> {
    return this.one({ name: `eq.${name}` });
  }

  async list(): Promise<ProjectRecord[]> {
    const { data } = await this.db.call<Row[]>('GET', '/rest/v1/projects', {
      query: { select: '*', order: 'created_at.desc' },
    });
    return (data ?? []).map(fromRow);
  }

  private async one(filter: Record<string, string>): Promise<ProjectRecord | undefined> {
    const { data } = await this.db.call<Row[]>('GET', '/rest/v1/projects', {
      query: { select: '*', limit: '1', ...filter },
    });
    return data?.[0] ? fromRow(data[0]) : undefined;
  }
}
