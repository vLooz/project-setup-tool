import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { migratedDb } from './helpers/pg.js';

let db: PGlite;
beforeEach(async () => {
  db = await migratedDb();
});

async function as<T>(role: string, sql: string, params: unknown[] = []): Promise<T[]> {
  await db.exec(`set role ${role}`);
  try {
    return (await db.query<T>(sql, params)).rows;
  } finally {
    await db.exec('reset role');
  }
}
const fails = (role: string, sql: string, params: unknown[] = []) => as(role, sql, params).then(() => 'ok', (e: Error) => e.message);

const UUID = '11111111-1111-4111-8111-111111111111';

describe('token functions', () => {
  it('stores, rotates, reads and deletes a token for the service role', async () => {
    await as('service_role', `select public.set_master_token('github', 'ghp_firstTOKEN', 'felix')`);
    expect(await as('service_role', `select public.get_master_token('github') as t`)).toEqual([{ t: 'ghp_firstTOKEN' }]);

    await as('service_role', `select public.set_master_token('github', 'ghp_secondTOKEN', 'felix')`);
    expect(await as('service_role', `select public.get_master_token('github') as t`)).toEqual([{ t: 'ghp_secondTOKEN' }]);
    expect(await db.query('select count(*)::int as n from vault.secrets')).toMatchObject({ rows: [{ n: 1 }] });

    expect(await as('service_role', `select public.delete_master_token('github') as d`)).toEqual([{ d: true }]);
    expect(await as('service_role', `select public.get_master_token('github') as t`)).toEqual([{ t: null }]);
    expect(await as('service_role', `select public.delete_master_token('github') as d`)).toEqual([{ d: false }]);
    expect(await db.query('select count(*)::int as n from vault.secrets')).toMatchObject({ rows: [{ n: 0 }] });
  });

  it('status lists providers without any token value', async () => {
    await as('service_role', `select public.set_master_token('vercel', 'vercel_TOKEN_123', 'felix')`);
    const rows = await as<Record<string, unknown>>('service_role', 'select * from public.master_token_status()');
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(['provider', 'updated_at', 'updated_by']);
    expect(JSON.stringify(rows)).not.toContain('vercel_TOKEN_123');
  });

  it.each([
    ['unknown provider', `select public.set_master_token('gitlab', 'abcdefghij', 'x')`, /unknown provider/],
    ['too short', `select public.set_master_token('github', 'short', 'x')`, /invalid length/],
  ])('rejects %s', async (_l, sql, re) => {
    expect(await fails('service_role', sql)).toMatch(re);
  });

  it.each(['anon', 'authenticated'])('is closed to %s', async (role) => {
    await as('service_role', `select public.set_master_token('github', 'ghp_firstTOKEN', 'felix')`);
    for (const sql of [
      `select public.get_master_token('github')`,
      `select public.set_master_token('github', 'ghp_evilTOKEN1', 'x')`,
      `select * from public.master_token_status()`,
      `select public.delete_master_token('github')`,
      `select * from public.master_token_refs`,
      `select * from public.projects`,
      `select * from public.audit_log`,
    ]) {
      expect(await fails(role, sql), sql).toMatch(/permission denied/);
    }
  });

  it('gives even the service role no direct access to the reference table or Vault', async () => {
    await as('service_role', `select public.set_master_token('github', 'ghp_firstTOKEN', 'felix')`);
    expect(await fails('service_role', 'select * from public.master_token_refs')).toMatch(/permission denied/);
    expect(await fails('service_role', 'select * from vault.decrypted_secrets')).toMatch(/permission denied/);
  });
});

describe('projects table', () => {
  const insert = `insert into public.projects (id, name, region, status, created_by, created_at, updated_at)
    values ($1, $2, 'eu-central-1', 'provisioning', 'claude', now(), now())`;

  it('enforces unique names with the unique-violation code', async () => {
    await as('service_role', insert, [UUID, 'my-app']);
    const err = await as('service_role', insert, ['22222222-2222-4222-8222-222222222222', 'my-app']).catch((e: { code?: string }) => e);
    expect((err as { code?: string }).code).toBe('23505');
  });

  it('rejects bad names and statuses', async () => {
    expect(await fails('service_role', insert, [UUID, 'Bad Name'])).toMatch(/check constraint/);
    await as('service_role', insert, [UUID, 'my-app']);
    expect(await fails('service_role', `update public.projects set status = 'weird'`)).toMatch(/check constraint/);
  });

  it('lets the service role read, insert and update, but not delete', async () => {
    await as('service_role', insert, [UUID, 'my-app']);
    await as('service_role', `update public.projects set status = 'ready' where id = $1`, [UUID]);
    expect(await as('service_role', 'select status from public.projects')).toEqual([{ status: 'ready' }]);
    expect(await fails('service_role', 'delete from public.projects')).toMatch(/permission denied/);
  });
});

describe('audit_log', () => {
  const row = `insert into public.audit_log (at, actor, action, outcome) values (now(), 'claude', 'create_project', 'ok')`;

  it('accepts inserts and reads for the service role', async () => {
    await as('service_role', row);
    expect(await as('service_role', 'select actor from public.audit_log')).toEqual([{ actor: 'claude' }]);
  });

  it('is append-only, even for the table owner', async () => {
    await as('service_role', row);
    expect(await fails('service_role', `update public.audit_log set actor = 'x'`)).toMatch(/permission denied/);
    expect(await fails('service_role', 'delete from public.audit_log')).toMatch(/permission denied/);
    // The owner bypasses grants, so the triggers are the second line of defence.
    await expect(db.exec(`update public.audit_log set actor = 'x'`)).rejects.toThrow(/append-only/);
    await expect(db.exec('delete from public.audit_log')).rejects.toThrow(/append-only/);
    await expect(db.exec('truncate public.audit_log')).rejects.toThrow(/append-only/);
  });
});
