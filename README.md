# project-setup-tool

One name in, a wired project out: a GitHub repo, a Supabase project in Frankfurt, and a Vercel project linked to the repo, with the Supabase values written into Vercel's environment variables.

Three layers so far:

1. **Worker** (`src/provision.ts`): does the provisioning.
2. **MCP server** (`src/mcp.ts`, `src/server.ts`): lets Claude voice chat and Claude Code call it as tools.
3. **Storage** (`supabase/migrations/0001_init.sql`, `src/supabase/`): project records, audit log and encrypted master tokens in the tool's own Supabase project.

Still to build: the dashboard (passkey login) and real OAuth.

## Use

```ts
import { provisionProject, resolveConfig } from './src/index.js';

const result = await provisionProject(
  {
    tokens,                 // your TokenSource (see below)
    fetch,                  // global fetch
    config: resolveConfig({ supabase: { organizationSlug: 'my-org' } }),
  },
  { name: 'My App' },       // region defaults to eu-central-1 (Frankfurt)
  (event) => console.log(event), // optional progress callback
);
```

The result holds the repo address, Supabase project URL, Vercel project and URL, and the names of the variables written. It never contains tokens, keys or passwords.

## MCP server

Four tools, all bound to the authenticated caller:

| Tool | What it does |
| --- | --- |
| `create_project` | Starts setup and returns at once with status `provisioning`. |
| `list_projects` | All projects, newest first. |
| `get_project_status` | Current step, or repo, live URL and variable names when ready, or the failed step and what already exists. |
| `add_env_variable` | Adds one variable to a ready project. Value is never echoed or logged. Variables the tool manages (`SUPABASE_*`) cannot be overwritten. |

```ts
import { createMcpHandler, bearerAuthenticator, createProjectService } from './src/index.js';

const service = createProjectService({ provisionDeps, store, audit });
export const POST = createMcpHandler({
  service,
  authenticate: bearerAuthenticator(verifyToken), // returns { actor } or null
});
```

`createMcpHandler` is a plain `(Request) => Response` function, so it works as a Vercel route handler. It is stateless: each request gets its own server.

Safety limits, because every Supabase project can cost money: at most 20 projects and 2 being set up at once (both configurable). Every tool call, and every background run, is written to the audit log with the caller's identity. A failed audit write stops a new project from starting.

## Run the tests

```bash
npm install
npm test          # 104 tests: mocked providers, service, MCP over HTTP, Supabase adapters, SQL on a local Postgres
npm run typecheck
```

## Storage

Apply `supabase/migrations/0001_init.sql` to the tool's own Supabase project (SQL editor or `supabase db push`). It creates:

- `projects`: one row per project, unique name, no secrets.
- `audit_log`: append-only. A trigger blocks update, delete and truncate for every role.
- `master_token_refs` plus four `SECURITY DEFINER` functions (`set_master_token`, `get_master_token`, `master_token_status`, `delete_master_token`). Tokens are stored as Vault secrets (encrypted at rest, key held by Supabase). Only the service role can run the functions; anon and authenticated get nothing; even the service role has no direct table or `vault.*` access.

```ts
const db = new PostgrestClient(fetch, process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!);
const store = new SupabaseProjectStore(db);
const audit = new SupabaseAuditLog(db);
const tokens = new SupabaseTokenSource(db);   // decrypts per call, caches nothing
const admin = new SupabaseTokenAdmin(db);     // dashboard: set / status / remove, no read-back
```

The migration is tested on a local Postgres (PGlite) with a stub in place of the Vault extension, so the access rules and constraints are verified but Vault's encryption itself is not.

**The remaining weak point:** the tool's own Supabase secret key. Whoever holds it can call `get_master_token`. Keep it only in Vercel's environment as a sensitive variable, and rotate it if in doubt. This is the trade-off of keeping the key in Vault instead of a separate key service.

## Design rules

- Master tokens are only reachable through `TokenSource.withToken(provider, fn)`. The real implementation decrypts inside that call (key in Supabase Vault) and drops the token afterwards.
- Each token is sent only to its own provider's host. Tests check this.
- Errors carry the provider's message, never request headers or bodies.
- A bad name or a non-European region is rejected before any API call.
- Only GET requests are retried, so nothing is created twice.
- If a step fails, a `ProvisionError` names the step and lists what already exists. **Nothing is deleted automatically.**
- Secret values (secret key, database password) are written to Vercel as sensitive variables, for production and preview only.

## Not verified against the real APIs yet

Everything above is tested against mocks written from the providers' current docs. Check these on the first live run:

1. **Supabase region.** Creating a project in a specific region sends `region_selection: { type: "specific", code: "eu-central-1" }`. The docs show the `smartGroup` form; the `specific` form is inferred from it.
2. **Supabase key fields.** The code reads `type` and `api_key` from the api-keys response, with `?reveal=true`.
3. **Vercel variables.** Payload follows the docs' Config/Secret model (`type` plus `visibility`).
4. **GitHub token type.** Creating a repo under a personal account may need a classic token; fine-grained tokens need "Administration: write" and are most reliable for an organisation. Check which one works for you.
5. **Vercel linking.** The Vercel GitHub integration must be installed for the repo's owner, or project creation fails.
6. **Live URL.** `https://<name>.vercel.app` is the expected address, not one read back from Vercel.

## Not built yet

- **OAuth.** `bearerAuthenticator` is the seam. `staticBearerVerifier` is one shared secret with no expiry or revocation, for local development only. Production needs a real authorization server so each Claude session is authorised on its own.
- **Not tried against a real Supabase project yet.** The PostgREST calls are tested against mocks; the SQL against PGlite. Check on first run: the `vault` functions' signatures on your project, that `sb_secret_` keys work in the `apikey` header for `/rest/v1/rpc/...`, and that the `public` schema is exposed in the API settings.
- **Background runs on Vercel.** `create_project` starts provisioning inside the same process and returns. A serverless function can be frozen once it has responded, so on Vercel this must move to a queue or a function that keeps running (`waitUntil`). Not done.
- **Not tested against a real MCP client app** such as Claude voice chat or Claude Code. The tests use the official SDK client.

## Things to know

- Supabase takes a minute or two to come up (default wait: 4 minutes). Run the worker as a background job, not inside a short request, and use the progress callback to record status.
- The database password is generated per project and stored only as `SUPABASE_DB_PASSWORD` in Vercel. Supabase cannot change it through the API afterwards.
- Retrying after a failure with the same name will collide with what was already created. Clean up or pick a new name.
