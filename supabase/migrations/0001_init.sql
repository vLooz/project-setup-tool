-- project-setup-tool: store, audit log and encrypted master-token storage.
-- Master tokens live in Supabase Vault (encrypted at rest, key managed by Supabase).
-- Nothing here is reachable by anon/authenticated; only the service role (the tool's
-- backend, using the secret key) may call the functions or touch the tables.

create table public.projects (
  id              uuid primary key,
  name            text not null unique check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  region          text not null,
  status          text not null check (status in ('provisioning', 'ready', 'failed')),
  current_step    text,
  completed_steps text[] not null default '{}',
  result          jsonb,
  failed_step     text,
  error           text,
  partial         jsonb,
  created_by      text not null,
  created_at      timestamptz not null,
  updated_at      timestamptz not null
);
create index projects_created_at_idx on public.projects (created_at desc);

create table public.audit_log (
  id           bigint generated always as identity primary key,
  at           timestamptz not null,
  actor        text not null,
  action       text not null,
  outcome      text not null check (outcome in ('ok', 'error')),
  project_id   text,
  project_name text,
  detail       text
);

-- Append-only: blocks UPDATE, DELETE and TRUNCATE for every role, the service role included.
create function public.audit_log_append_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'audit_log is append-only';
end $$;

create trigger audit_log_no_change before update or delete on public.audit_log
  for each row execute function public.audit_log_append_only();
create trigger audit_log_no_truncate before truncate on public.audit_log
  for each statement execute function public.audit_log_append_only();

-- Which Vault secret holds which provider's master token. No token values here.
create table public.master_token_refs (
  provider   text primary key check (provider in ('github', 'supabase', 'vercel')),
  secret_id  uuid not null,
  updated_at timestamptz not null default now(),
  updated_by text not null
);

alter table public.projects          enable row level security;
alter table public.audit_log         enable row level security;
alter table public.master_token_refs enable row level security;
-- No policies on purpose: anon and authenticated see nothing. The service role bypasses RLS,
-- so table grants below are what limit it.

revoke all on public.projects, public.audit_log, public.master_token_refs from public, anon, authenticated, service_role;
grant select, insert, update on public.projects  to service_role;
grant select, insert         on public.audit_log to service_role;
-- master_token_refs: no direct grants at all, only the functions below touch it.

-- Token functions. SECURITY DEFINER so the service role never needs access to vault.* itself.

create function public.set_master_token(p_provider text, p_token text, p_actor text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if p_provider not in ('github', 'supabase', 'vercel') then
    raise exception 'unknown provider %', p_provider;
  end if;
  if p_token is null or length(p_token) < 8 or length(p_token) > 4096 then
    raise exception 'token has an invalid length';
  end if;

  select secret_id into v_id from public.master_token_refs where provider = p_provider;
  if v_id is null then
    v_id := vault.create_secret(p_token, 'master_token_' || p_provider, 'Master token for ' || p_provider);
  else
    perform vault.update_secret(v_id, p_token);
  end if;

  insert into public.master_token_refs (provider, secret_id, updated_at, updated_by)
  values (p_provider, v_id, now(), p_actor)
  on conflict (provider) do update
    set secret_id = excluded.secret_id, updated_at = now(), updated_by = excluded.updated_by;
end $$;

create function public.get_master_token(p_provider text)
returns text language sql security definer set search_path = '' stable as $$
  select s.decrypted_secret
  from public.master_token_refs r
  join vault.decrypted_secrets s on s.id = r.secret_id
  where r.provider = p_provider;
$$;

create function public.master_token_status()
returns table (provider text, updated_at timestamptz, updated_by text)
language sql security definer set search_path = '' stable as $$
  select r.provider, r.updated_at, r.updated_by from public.master_token_refs r order by r.provider;
$$;

create function public.delete_master_token(p_provider text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  select secret_id into v_id from public.master_token_refs where provider = p_provider;
  if v_id is null then
    return false;
  end if;
  delete from public.master_token_refs where provider = p_provider;
  delete from vault.secrets where id = v_id;
  return true;
end $$;

revoke all on function
  public.set_master_token(text, text, text),
  public.get_master_token(text),
  public.master_token_status(),
  public.delete_master_token(text)
from public, anon, authenticated;
grant execute on function
  public.set_master_token(text, text, text),
  public.get_master_token(text),
  public.master_token_status(),
  public.delete_master_token(text)
to service_role;
