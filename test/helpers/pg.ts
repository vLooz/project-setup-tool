import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

/**
 * Local Postgres for testing the migration. Supabase's Vault extension is replaced by a stub
 * with the same function names (it stores plaintext; only the access rules are under test),
 * and Supabase's default grants on the public schema are reproduced.
 */
export async function migratedDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    create schema vault;
    create table vault.secrets (id uuid primary key default gen_random_uuid(), name text, description text, secret text not null);
    create view vault.decrypted_secrets as select id, name, description, secret as decrypted_secret from vault.secrets;
    create function vault.create_secret(new_secret text, new_name text default null, new_description text default '')
      returns uuid language sql as $$ insert into vault.secrets (secret, name, description) values (new_secret, new_name, new_description) returning id $$;
    create function vault.update_secret(secret_id uuid, new_secret text default null)
      returns void language sql as $$ update vault.secrets set secret = new_secret where id = secret_id $$;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  await db.exec(readFileSync(new URL('../../supabase/migrations/0001_init.sql', import.meta.url), 'utf8'));
  return db;
}
