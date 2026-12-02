import { describe, expect, it, vi } from 'vitest';
import { InMemoryAuditLog } from '../src/audit.js';
import { ConflictError, LimitError, NotFoundError, ProvisionError, ValidationError } from '../src/errors.js';
import type { StepListener } from '../src/provision.js';
import { ProjectService, type ServiceDeps } from '../src/service.js';
import { InMemoryProjectStore } from '../src/store.js';
import type { CreateProjectInput, CreateProjectResult } from '../src/types.js';

const MANAGED = ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_DB_PASSWORD'];

function fakeResult(name: string): CreateProjectResult {
  return {
    name,
    region: 'eu-central-1',
    github: { fullName: `felix/${name}`, htmlUrl: `https://github.com/felix/${name}`, cloneUrl: `https://github.com/felix/${name}.git`, defaultBranch: 'main' },
    supabase: { ref: 'abcdefghijklmnopqrst', url: 'https://abcdefghijklmnopqrst.supabase.co', region: 'eu-central-1' },
    vercel: { projectId: 'prj_1', url: `https://${name}.vercel.app` },
    envVarNames: MANAGED,
    steps: [],
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

type Provision = ServiceDeps['provision'];

function build(opts: { provision?: Provision; maxProjects?: number; maxConcurrentProvisioning?: number } = {}) {
  const store = new InMemoryProjectStore();
  const audit = new InMemoryAuditLog();
  const setEnvVar = vi.fn(async () => undefined);
  let n = 0;
  const provision: Provision =
    opts.provision ??
    (async (input: CreateProjectInput, onStep: StepListener) => {
      await onStep({ step: 'github', status: 'started' });
      await onStep({ step: 'github', status: 'done' });
      return fakeResult(input.name);
    });
  const service = new ProjectService({
    store,
    audit,
    provision,
    setEnvVar,
    defaultRegion: 'eu-central-1',
    newId: () => `id-${++n}`,
    maxProjects: opts.maxProjects,
    maxConcurrentProvisioning: opts.maxConcurrentProvisioning,
  });
  return { service, store, audit, setEnvVar };
}

describe('createProject', () => {
  it('returns at once with "provisioning" and finishes in the background', async () => {
    const gate = deferred();
    const { service, store } = build({
      provision: async (input, onStep) => {
        await onStep({ step: 'github', status: 'started' });
        await gate.promise;
        await onStep({ step: 'github', status: 'done' });
        return fakeResult(input.name);
      },
    });

    const created = await service.createProject('claude', { name: 'My App' });
    expect(created).toMatchObject({ name: 'my-app', status: 'provisioning', region: 'eu-central-1', createdBy: 'claude' });

    await vi.waitFor(async () => expect((await store.findById(created.id))?.currentStep).toBe('github'));
    expect((await store.findById(created.id))?.status).toBe('provisioning');

    gate.resolve();
    await service.idle();

    const done = await store.findById(created.id);
    expect(done).toMatchObject({ status: 'ready', completedSteps: ['github'] });
    expect(done?.currentStep).toBeUndefined();
    expect(done?.result?.vercel.url).toBe('https://my-app.vercel.app');
  });

  it('marks the project failed and keeps the step and what already exists', async () => {
    const { service, store } = build({
      provision: async () => {
        throw new ProvisionError('supabase-ready', { github: { owner: 'felix', name: 'my-app', fullName: 'felix/my-app', htmlUrl: 'u', cloneUrl: 'c', defaultBranch: 'main' } }, new Error('timed out'));
      },
    });
    const { id } = await service.createProject('claude', { name: 'My App' });
    await service.idle();

    const failed = await store.findById(id);
    expect(failed).toMatchObject({ status: 'failed', failedStep: 'supabase-ready' });
    expect(failed?.error).toContain('timed out');
    expect(failed?.partial?.github?.fullName).toBe('felix/my-app');
  });

  it('marks the project failed for unexpected errors too', async () => {
    const { service, store } = build({ provision: async () => { throw new Error('kaboom'); } });
    const { id } = await service.createProject('claude', { name: 'My App' });
    await service.idle();
    expect(await store.findById(id)).toMatchObject({ status: 'failed', error: 'kaboom' });
  });

  it('refuses a name that is already taken, however it is spelled', async () => {
    const { service } = build();
    await service.createProject('claude', { name: 'My App' });
    await expect(service.createProject('claude', { name: 'my-app' })).rejects.toBeInstanceOf(ConflictError);
    await service.idle();
  });

  it('rejects bad names and regions before storing anything', async () => {
    const { service, store } = build();
    await expect(service.createProject('claude', { name: '!' })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.createProject('claude', { name: 'ok-name', region: 'us-east-1' })).rejects.toBeInstanceOf(ValidationError);
    expect(await store.list()).toHaveLength(0);
  });

  it('stops at the project limit', async () => {
    const { service } = build({ maxProjects: 2 });
    await service.createProject('claude', { name: 'one' });
    await service.createProject('claude', { name: 'two' });
    await service.idle();
    await expect(service.createProject('claude', { name: 'three' })).rejects.toBeInstanceOf(LimitError);
  });

  it('limits how many projects are set up in parallel', async () => {
    const gate = deferred();
    const { service } = build({
      maxConcurrentProvisioning: 2,
      provision: async (input) => {
        await gate.promise;
        return fakeResult(input.name);
      },
    });
    await service.createProject('claude', { name: 'one' });
    await service.createProject('claude', { name: 'two' });
    await expect(service.createProject('claude', { name: 'three' })).rejects.toThrow(/already being set up/);

    gate.resolve();
    await service.idle();
    await expect(service.createProject('claude', { name: 'three' })).resolves.toMatchObject({ name: 'three' });
    await service.idle();
  });

  it('does not start provisioning when the audit log cannot be written', async () => {
    const provision = vi.fn();
    const { service, store, audit } = build({ provision });
    audit.record = async () => {
      throw new Error('audit down');
    };
    await expect(service.createProject('claude', { name: 'My App' })).rejects.toThrow('audit down');
    expect(provision).not.toHaveBeenCalled();
    expect((await store.list())[0]).toMatchObject({ status: 'failed' });
  });
});

describe('getProject and listProjects', () => {
  it('finds a project by id or by any spelling of its name', async () => {
    const { service } = build();
    const { id } = await service.createProject('claude', { name: 'My App' });
    await service.idle();

    expect((await service.getProject('claude', id)).name).toBe('my-app');
    expect((await service.getProject('claude', 'My App')).id).toBe(id);
    await expect(service.getProject('claude', 'nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lists newest first', async () => {
    let t = 0;
    const store = new InMemoryProjectStore();
    const service = new ProjectService({
      store,
      audit: new InMemoryAuditLog(),
      provision: async (i) => fakeResult(i.name),
      setEnvVar: async () => undefined,
      defaultRegion: 'eu-central-1',
      now: () => new Date(Date.UTC(2026, 11, 2, 12, 0, t++)),
    });
    await service.createProject('claude', { name: 'first' });
    await service.createProject('claude', { name: 'second' });
    await service.idle();
    expect((await service.listProjects('claude')).map((p) => p.name)).toEqual(['second', 'first']);
  });
});

describe('addEnvVariable', () => {
  async function ready() {
    const ctx = build();
    await ctx.service.createProject('claude', { name: 'My App' });
    await ctx.service.idle();
    return ctx;
  }

  it('writes the variable to the project and echoes no value', async () => {
    const { service, setEnvVar } = await ready();
    const out = await service.addEnvVariable('claude', { project: 'my-app', key: 'STRIPE_KEY', value: 'sk_live_VALUE', secret: true });

    expect(setEnvVar).toHaveBeenCalledWith('prj_1', 'STRIPE_KEY', 'sk_live_VALUE', true);
    expect(out).toEqual({ project: 'my-app', key: 'STRIPE_KEY', secret: true });
    expect(JSON.stringify(out)).not.toContain('sk_live_VALUE');
  });

  it('keeps the value out of the audit log', async () => {
    const { service, audit } = await ready();
    await service.addEnvVariable('claude', { project: 'my-app', key: 'STRIPE_KEY', value: 'sk_live_VALUE', secret: true });
    const entry = audit.entries.find((e) => e.action === 'add_env_variable');
    expect(entry).toMatchObject({ actor: 'claude', outcome: 'ok', projectName: 'my-app' });
    expect(entry?.detail).toBe('key=STRIPE_KEY secret=true');
    expect(JSON.stringify(audit.entries)).not.toContain('sk_live_VALUE');
  });

  it.each(MANAGED)('will not overwrite %s, which the tool manages', async (key) => {
    const { service, setEnvVar } = await ready();
    await expect(service.addEnvVariable('claude', { project: 'my-app', key, value: 'x', secret: true })).rejects.toBeInstanceOf(ConflictError);
    expect(setEnvVar).not.toHaveBeenCalled();
  });

  it('only works on ready projects', async () => {
    const gate = deferred();
    const { service, setEnvVar } = build({ provision: async (i) => { await gate.promise; return fakeResult(i.name); } });
    await service.createProject('claude', { name: 'My App' });
    await expect(service.addEnvVariable('claude', { project: 'my-app', key: 'A', value: 'x', secret: false })).rejects.toThrow(/provisioning, not ready/);
    expect(setEnvVar).not.toHaveBeenCalled();
    gate.resolve();
    await service.idle();
  });

  it.each([
    ['1BAD', 'x'],
    ['has space', 'x'],
    ['OK_KEY', ''],
    ['OK_KEY', 'v'.repeat(4097)],
  ])('rejects key %j with value length %#', async (key, value) => {
    const { service, setEnvVar } = await ready();
    await expect(service.addEnvVariable('claude', { project: 'my-app', key, value, secret: true })).rejects.toBeInstanceOf(ValidationError);
    expect(setEnvVar).not.toHaveBeenCalled();
  });
});

describe('audit log', () => {
  it('records who did what, including failures and the background run', async () => {
    const { service, audit } = build();
    await service.createProject('claude-1', { name: 'My App' });
    await service.idle();
    await service.listProjects('claude-1');
    await service.getProject('claude-2', 'my-app');
    await service.getProject('claude-2', 'missing').catch(() => undefined);

    expect(audit.entries.map((e) => [e.actor, e.action, e.outcome])).toEqual([
      ['claude-1', 'create_project', 'ok'],
      ['claude-1', 'provision', 'ok'],
      ['claude-1', 'list_projects', 'ok'],
      ['claude-2', 'get_project_status', 'ok'],
      ['claude-2', 'get_project_status', 'error'],
    ]);
  });
});
