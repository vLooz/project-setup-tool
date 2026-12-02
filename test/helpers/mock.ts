import { resolveConfig, type PartialWorkerConfig } from '../../src/config.js';
import type { FetchLike } from '../../src/http.js';
import { staticTokenSource } from '../../src/tokens.js';
import type { ProvisionDeps } from '../../src/provision.js';

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export interface Reply {
  status?: number;
  json?: unknown;
}

export type Handler = (call: Call, n: number) => Reply | Promise<Reply>;

/** A fetch that answers from a route table keyed "METHOD /path" and records every call. */
export function mockFetch(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: u, headers, body });

    const key = `${method} ${u.pathname}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ message: `no mock route for ${key}` }), { status: 599 });

    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const reply = await handler({ method, url: u, headers, body }, n);
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), {
      status: reply.status ?? 200,
    });
  };

  return {
    fetch,
    calls,
    count: (key: string) => counts.get(key) ?? 0,
    keys: () => calls.map((c) => `${c.method} ${c.url.pathname}`),
  };
}

export const TOKENS = {
  github: 'ghp_TESTTOKEN',
  supabase: 'sbp_TESTTOKEN',
  vercel: 'vcl_TESTTOKEN',
};

export const REF = 'abcdefghijklmnopqrst';
export const DB_PASSWORD = 'test-db-password-123';

/** Routes for a run where every provider says yes. Supabase needs three polls to turn healthy. */
export function happyRoutes(overrides: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'POST /user/repos': () => ({
      status: 201,
      json: {
        name: 'my-app',
        full_name: 'felix/my-app',
        html_url: 'https://github.com/felix/my-app',
        clone_url: 'https://github.com/felix/my-app.git',
        default_branch: 'main',
        owner: { login: 'felix' },
      },
    }),
    'POST /v1/projects': () => ({
      status: 201,
      json: { ref: REF, status: 'COMING_UP', region: 'eu-central-1', name: 'my-app' },
    }),
    [`GET /v1/projects/${REF}`]: (_call, n) => ({
      json: { ref: REF, status: n < 3 ? 'COMING_UP' : 'ACTIVE_HEALTHY' },
    }),
    [`GET /v1/projects/${REF}/api-keys`]: () => ({
      json: [
        { type: 'publishable', name: 'default', api_key: 'sb_publishable_PUB' },
        { type: 'secret', name: 'default', api_key: 'sb_secret_SECRET' },
      ],
    }),
    'POST /v11/projects': () => ({ json: { id: 'prj_123', name: 'my-app' } }),
    'POST /v10/projects/prj_123/env': () => ({ status: 201, json: { created: [], failed: [] } }),
    ...overrides,
  };
}

/** Deps with a fake clock: sleeping advances time instantly and is recorded. */
export function makeDeps(
  fetch: FetchLike,
  config: Partial<PartialWorkerConfig> = {},
): { deps: ProvisionDeps; sleeps: number[] } {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    deps: {
      tokens: staticTokenSource(TOKENS),
      fetch,
      config: resolveConfig({ supabase: { organizationSlug: 'my-org' }, ...config }),
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
      randomPassword: () => DB_PASSWORD,
    },
  };
}
