import { describe, expect, it } from 'vitest';
import { ApiError, ConflictError, NotFoundError, ValidationError } from '../src/errors.js';
import type { ProjectRecord } from '../src/store.js';
import { SupabaseAuditLog } from '../src/supabase/audit.js';
import { PostgrestClient } from '../src/supabase/postgrest.js';
import { SupabaseProjectStore } from '../src/supabase/store.js';
import { SupabaseTokenAdmin, SupabaseTokenSource } from '../src/supabase/tokens.js';
import { mockFetch, type Handler } from './helpers/mock.js';

const BASE = 'https://tool.supabase.co';
const KEY = 'sb_secret_APPKEY';
const ID = '11111111-1111-4111-8111-111111111111';

function setup(routes: Record<string, Handler>) {
  const m = mockFetch(routes);
  return { m, db: new PostgrestClient(m.fetch, BASE, KEY) };
}

const record: ProjectRecord = {
  id: ID, name: 'my-app', region: 'eu-central-1', status: 'provisioning', completedSteps: [],
  createdBy: 'claude', createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
};
const row = {
  id: ID, name: 'my-app', region: 'eu-central-1', status: 'ready', current_step: null, completed_steps: ['github'],
  result: null, failed_step: null, error: null, partial: null, created_by: 'claude',
  created_at: '2026-12-02T10:00:00+00:00', updated_at: '2026-12-02T10:05:00.123456+00:00',
};

describe('PostgrestClient', () => {
  it('sends the secret key in the apikey header only', async () => {
    const { m, db } = setup({ 'GET /rest/v1/projects': () => ({ json: [] }) });
    await db.call('GET', '/rest/v1/projects');
    const h = m.calls[0]!.headers;
    expect(h.apikey).toBe(KEY);
    expect(h.authorization).toBeUndefined();
    expect(m.calls[0]!.url.toString()).not.toContain(KEY);
  });

  it('refuses plain http and a missing key', () => {
    const { m } = setup({});
    expect(() => new PostgrestClient(m.fetch, 'http://evil.example', KEY)).toThrow(/https/);
    expect(() => new PostgrestClient(m.fetch, BASE, '')).toThrow(/missing/);
  });

  it('never puts the key in an error', async () => {
    const { db } = setup({ 'GET /rest/v1/x': () => ({ status: 401, json: { message: 'Invalid API key' } }) });
    const err = await db.call('GET', '/rest/v1/x').catch((e: Error) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(JSON.stringify(err)).not.toContain(KEY);
    expect((err as Error).message).not.toContain(KEY);
  });
});

describe('SupabaseProjectStore', () => {
  it('inserts with snake_case columns and nulls for unset fields', async () => {
    const { m, db } = setup({ 'POST /rest/v1/projects': () => ({ status: 201 }) });
    await new SupabaseProjectStore(db).insert(record);
    expect(m.calls[0]!.headers.prefer).toBe('return=minimal');
    expect(m.calls[0]!.body).toMatchObject({ id: ID, name: 'my-app', created_by: 'claude', current_step: null, result: null, completed_steps: [] });
  });

  it('turns a unique violation into ConflictError', async () => {
    const { db } = setup({ 'POST /rest/v1/projects': () => ({ status: 409, json: { code: '23505', message: 'duplicate key' } }) });
    await expect(new SupabaseProjectStore(db).insert(record)).rejects.toBeInstanceOf(ConflictError);
  });

  it('lets other insert errors through', async () => {
    const { db } = setup({ 'POST /rest/v1/projects': () => ({ status: 500, json: { message: 'boom' } }) });
    await expect(new SupabaseProjectStore(db).insert(record)).rejects.toBeInstanceOf(ApiError);
  });

  it('maps rows back, normalising timestamps and dropping nulls', async () => {
    const { db } = setup({ 'GET /rest/v1/projects': () => ({ json: [row] }) });
    const found = await new SupabaseProjectStore(db).findByName('my-app');
    expect(found).toEqual({
      id: ID, name: 'my-app', region: 'eu-central-1', status: 'ready', completedSteps: ['github'],
      createdBy: 'claude', createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-02T10:05:00.123Z',
    });
  });

  it('queries by name with a filter, not string-built SQL', async () => {
    const { m, db } = setup({ 'GET /rest/v1/projects': () => ({ json: [] }) });
    const store = new SupabaseProjectStore(db);
    expect(await store.findByName('a&select=*')).toBeUndefined();
    expect(m.calls[0]!.url.searchParams.get('name')).toBe('eq.a&select=*');
    expect(m.calls[0]!.url.searchParams.get('select')).toBe('*');
  });

  it('answers undefined for a non-UUID id without calling the database', async () => {
    const { m, db } = setup({});
    expect(await new SupabaseProjectStore(db).findById('My App')).toBeUndefined();
    expect(m.calls).toHaveLength(0);
  });

  it('lists newest first', async () => {
    const { m, db } = setup({ 'GET /rest/v1/projects': () => ({ json: [row] }) });
    await new SupabaseProjectStore(db).list();
    expect(m.calls[0]!.url.searchParams.get('order')).toBe('created_at.desc');
  });

  it('patches only what is given and turns undefined into null to clear a field', async () => {
    const { m, db } = setup({ 'PATCH /rest/v1/projects': () => ({ json: [row] }) });
    await new SupabaseProjectStore(db).update(ID, { status: 'ready', currentStep: undefined, updatedAt: 't' });
    const call = m.calls[0]!;
    expect(call.url.searchParams.get('id')).toBe(`eq.${ID}`);
    expect(call.headers.prefer).toBe('return=representation');
    expect(call.body).toEqual({ status: 'ready', current_step: null, updated_at: 't' });
  });

  it('throws NotFoundError when nothing was updated or the id is not a UUID', async () => {
    const { db } = setup({ 'PATCH /rest/v1/projects': () => ({ json: [] }) });
    const store = new SupabaseProjectStore(db);
    await expect(store.update(ID, { status: 'failed' })).rejects.toBeInstanceOf(NotFoundError);
    await expect(store.update('nope', { status: 'failed' })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('SupabaseAuditLog', () => {
  it('writes one row and fails loudly when the write fails', async () => {
    const ok = setup({ 'POST /rest/v1/audit_log': () => ({ status: 201 }) });
    await new SupabaseAuditLog(ok.db).record({ at: 't', actor: 'claude', action: 'list_projects', outcome: 'ok' });
    expect(ok.m.calls[0]!.body).toEqual({
      at: 't', actor: 'claude', action: 'list_projects', outcome: 'ok', project_id: null, project_name: null, detail: null,
    });

    const bad = setup({ 'POST /rest/v1/audit_log': () => ({ status: 503, json: {} }) });
    await expect(new SupabaseAuditLog(bad.db).record({ at: 't', actor: 'a', action: 'list_projects', outcome: 'ok' })).rejects.toBeInstanceOf(ApiError);
  });
});

describe('SupabaseTokenSource', () => {
  it('fetches the token per call and hands it only to the callback', async () => {
    const { m, db } = setup({ 'POST /rest/v1/rpc/get_master_token': () => ({ json: 'ghp_SECRETTOKEN' }) });
    const source = new SupabaseTokenSource(db);
    expect(await source.withToken('github', async (t) => t.length)).toBe(15);
    await source.withToken('github', async () => undefined);
    expect(m.calls).toHaveLength(2); // nothing cached
    expect(m.calls[0]!.body).toEqual({ p_provider: 'github' });
  });

  it('says clearly when no token is stored', async () => {
    const { db } = setup({ 'POST /rest/v1/rpc/get_master_token': () => ({ json: null }) });
    const err = await new SupabaseTokenSource(db).withToken('vercel', async () => 1).catch((e: Error) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as Error).message).toContain('vercel');
  });
});

describe('SupabaseTokenAdmin', () => {
  it('sets, lists status and removes, with no way to read a token back', async () => {
    const { m, db } = setup({
      'POST /rest/v1/rpc/set_master_token': () => ({ status: 200 }),
      'POST /rest/v1/rpc/master_token_status': () => ({ json: [{ provider: 'github', updated_at: '2026-12-02T10:00:00+00:00', updated_by: 'felix' }] }),
      'POST /rest/v1/rpc/delete_master_token': () => ({ json: true }),
    });
    const admin = new SupabaseTokenAdmin(db);
    await admin.set('github', 'ghp_SECRETTOKEN', 'felix');
    expect(m.calls[0]!.body).toEqual({ p_provider: 'github', p_token: 'ghp_SECRETTOKEN', p_actor: 'felix' });
    const status = await admin.status();
    expect(status).toEqual([{ provider: 'github', updatedAt: '2026-12-02T10:00:00.000Z', updatedBy: 'felix' }]);
    expect(JSON.stringify(status)).not.toContain('SECRETTOKEN');
    expect(await admin.remove('github')).toBe(true);
    expect('get' in admin || 'read' in admin).toBe(false);
  });

  it('validates provider and token before calling the database', async () => {
    const { m, db } = setup({});
    const admin = new SupabaseTokenAdmin(db);
    await expect(admin.set('gitlab', 'abcdefghij', 'x')).rejects.toBeInstanceOf(ValidationError);
    await expect(admin.set('github', 'short', 'x')).rejects.toBeInstanceOf(ValidationError);
    await expect(admin.set('github', 'has space in it', 'x')).rejects.toBeInstanceOf(ValidationError);
    await expect(admin.remove('nope')).rejects.toBeInstanceOf(ValidationError);
    expect(m.calls).toHaveLength(0);
  });

  it('does not leak the token in a failed-call error', async () => {
    const { db } = setup({ 'POST /rest/v1/rpc/set_master_token': () => ({ status: 400, json: { message: 'token has an invalid length' } }) });
    const err = await new SupabaseTokenAdmin(db).set('github', 'ghp_SECRETTOKEN', 'felix').catch((e: Error) => e);
    expect(JSON.stringify(err)).not.toContain('SECRETTOKEN');
    expect((err as Error).message).not.toContain('SECRETTOKEN');
  });
});
