# Hand-off: project-setup-tool

You are continuing a project started in a Claude chat session. Read this whole file, then `README.md`, then run `npm install && npm test && npm run typecheck` (expect 6 test files, 104 tests, clean typecheck) before changing anything.

## Goal (Felix's words, condensed)
A personal "one-click hosted project setup" tool. Felix enters a project name once; the tool provisions a GitHub repo, a Supabase project and a Vercel project linked to the repo, writes the env variables, and stores the three master tokens safely. It must be callable from Claude voice chat and Claude Code sessions (MCP server, plus a Claude Code skill). A tiny hosted dashboard exists only for pasting master tokens once and seeing project status; day to day it should work invisibly.

## Decisions already made (do not reopen without a reason)
- The tool itself runs on **Vercel + Supabase**.
- Dashboard login: **passkey only** (WebAuthn). No passwords, no magic links.
- Master tokens: stored as **Supabase Vault** secrets in the tool's own Supabase project; access only through SECURITY DEFINER functions callable by the service role.
- Every new project defaults to **Germany (Frankfurt, `eu-central-1`)**. No region prompt. Only European regions are accepted.
- Nothing is deleted automatically when provisioning fails; the error carries what already exists.
- Safety limits: max 20 projects, max 2 provisioning at once (configurable). Every tool call and background run is audit-logged with the caller identity; a failed audit write stops a new project from starting.

## What exists (all tested)
Stack: TypeScript, NodeNext ESM, strict, vitest, zod v4, `@modelcontextprotocol/sdk` 1.32.x, PGlite for SQL tests.

- `src/provision.ts` + `src/providers/{github,supabase,vercel}.ts`: the worker. Steps: github, supabase-create, supabase-ready (polls), supabase-keys, vercel-project, vercel-env. Tokens only via `TokenSource.withToken(provider, fn)`.
- `src/service.ts`: `ProjectService` (create_project returns at once and runs a background job; list; get by id or name; add_env_variable; limits; audit).
- `src/mcp.ts`, `src/server.ts`: four MCP tools (`create_project`, `list_projects`, `get_project_status`, `add_env_variable`) and `createMcpHandler({service, authenticate})`, a stateless `(Request) => Response` for a Vercel route. `staticBearerVerifier` is local/test only.
- `supabase/migrations/0001_init.sql`: `projects`, append-only `audit_log`, `master_token_refs`, functions `set_master_token`, `get_master_token`, `master_token_status`, `delete_master_token`; RLS on, no policies; grants only to `service_role`.
- `src/supabase/`: `PostgrestClient` (secret key in `apikey` header only), `SupabaseProjectStore`, `SupabaseAuditLog`, `SupabaseTokenSource` (decrypts per call, no cache), `SupabaseTokenAdmin` (set/status/remove, deliberately no read-back).
- Tests: `test/` (mocks in `test/helpers/mock.ts`, local Postgres in `test/helpers/pg.ts`).

## Not built yet, in suggested order
1. **Deploy skeleton + first live run.** Create the tool's own Supabase project (Frankfurt), apply the migration, put `SUPABASE_URL` and `SUPABASE_SECRET_KEY` into Vercel as sensitive variables, add a Vercel route exposing `createMcpHandler`, wire real `fetch`, `SupabaseProjectStore`, `SupabaseAuditLog`, `SupabaseTokenSource`. Then verify every item under "Unverified assumptions" below against the real APIs and fix the code and README accordingly.
2. **Background runs on Vercel.** Provisioning takes 1 to 3 minutes (Supabase startup); a serverless function can be frozen after it responds. Use `waitUntil` with a sufficient `maxDuration`, or a queue/workflow. Check current Vercel limits first. Add a sweeper that marks stale `provisioning` records (no update for N minutes) as failed, and consider resumable steps.
3. **Dashboard** (small Vercel page): passkey registration and login (e.g. `@simplewebauthn/server`), a passkeys table in Supabase, token form (paste once, shows status only, never displays a token), project list with status. Solve the first-passkey bootstrap safely, e.g. a one-time bootstrap secret in an env var that is disabled after the first registration. Session cookie: httpOnly, secure, short-lived. CSRF protection on state-changing routes.
4. **Real authentication for MCP (OAuth).** Replace `staticBearerVerifier`. Claude clients connect to a remote MCP server via OAuth per the MCP authorization spec (OAuth 2.1 with PKCE, protected-resource and authorization-server metadata, dynamic client registration). The consent step should reuse the passkey login. Check the current MCP spec and Claude's connector requirements before designing; each Claude session should be authorised and revocable on its own. Put the OAuth state in Supabase.
5. **Claude Code skill** (and voice usage notes): a skill that calls the MCP tools, polls `get_project_status`, and explains the flow; document how to add the server as a connector in Claude chat/voice and Claude Code.
6. **Cleanup tooling** for failed provisioning (list what exists, delete only on explicit confirmation), and a `delete`/archive story for projects.

## Unverified assumptions (check on first live run)
1. Supabase create-project: `region_selection: { type: "specific", code: "eu-central-1" }` is inferred from the documented `smartGroup` form.
2. Supabase api-keys response: code reads `type` and `api_key` with `?reveal=true`; publishable/secret key types.
3. Vercel env payload: `type: "sensitive"` plus `visibility`; sensitive vars only for production and preview.
4. GitHub token type: personal-account repo creation may need a classic token; fine-grained needs "Administration: write".
5. Vercel linking needs the Vercel GitHub integration installed for the repo owner.
6. Live URL `https://<name>.vercel.app` is expected, not read back.
7. Storage: `vault.create_secret/update_secret/decrypted_secrets` signatures on the real project; `sb_secret_` keys accepted in the `apikey` header for `/rest/v1/rpc/...`; the `public` schema exposed in API settings. SQL tests use a Vault stub, so Vault encryption itself is untested.

## Security principles (keep)
- Master tokens are only visible inside a `withToken` callback; each token goes only to its own provider's host.
- Errors never contain request headers or bodies; secrets never appear in MCP replies, logs or the audit log.
- Only GET requests are retried (never create things twice).
- Known remaining risk: whoever holds the tool's own Supabase secret key can call `get_master_token`. Keep it only as a sensitive Vercel variable; rotate if in doubt. Say so honestly in docs.
- Never commit tokens or `.env` files.

## How to work with Felix
- He is Felix von Looz, UX specialist, Cologne. Speak English with him (he asked to switch from German).
- Ask clarifying questions **one at a time**, as multiple-choice (AskUserQuestion), not several at once.
- Keep replies short and plain; he is not a developer by training. Explain trade-offs in a sentence, recommend one option.
- Verify current provider docs (web) before relying on API shapes; they change.
- Finish each piece with tests and a typecheck, update `README.md` ("Not verified" / "Not built yet" lists) and say what is still unverified.
