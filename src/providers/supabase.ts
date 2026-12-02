import { TimeoutError } from '../errors.js';
import { defaultSleep, request, type FetchLike, type Sleep } from '../http.js';

const BASE_URL = 'https://api.supabase.com';

export interface SupabaseKeys {
  publishable: string;
  secret: string;
}

interface RawProject {
  ref: string;
  status: string;
  region?: string;
}

interface RawApiKey {
  type?: string | null;
  name?: string;
  api_key?: string | null;
}

export interface SupabaseOptions {
  sleep?: Sleep;
  now?: () => number;
}

export function supabaseClient(fetch: FetchLike, token: string, options: SupabaseOptions = {}) {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown, query?: Record<string, string>) =>
    request<T>({ fetch, provider: 'supabase', baseUrl: BASE_URL, token, method, path, body, query, sleep });

  const findKey = (keys: RawApiKey[], type: 'publishable' | 'secret') =>
    keys.find((k) => k.type === type && typeof k.api_key === 'string' && k.api_key.length > 0)?.api_key ?? undefined;

  return {
    projectUrl: (ref: string) => `https://${ref}.supabase.co`,

    async createProject(input: {
      name: string;
      organizationSlug: string;
      dbPass: string;
      regionCode: string;
    }): Promise<RawProject> {
      return call<RawProject>('POST', '/v1/projects', {
        name: input.name,
        organization_slug: input.organizationSlug,
        db_pass: input.dbPass,
        region_selection: { type: 'specific', code: input.regionCode },
      });
    },

    getProject(ref: string): Promise<RawProject> {
      return call<RawProject>('GET', `/v1/projects/${encodeURIComponent(ref)}`);
    },

    /** Polls until the project reports ACTIVE_HEALTHY. Creation usually takes a minute or two. */
    async waitUntilHealthy(ref: string, opts: { pollIntervalMs: number; timeoutMs: number }): Promise<void> {
      const deadline = now() + opts.timeoutMs;
      for (;;) {
        const project = await this.getProject(ref);
        if (project.status === 'ACTIVE_HEALTHY') return;
        if (project.status === 'INIT_FAILED') {
          throw new Error(`Supabase project ${ref} failed to initialise (status INIT_FAILED).`);
        }
        if (now() >= deadline) {
          throw new TimeoutError(
            `Supabase project ${ref} was still "${project.status}" after ${Math.round(opts.timeoutMs / 1000)}s.`,
          );
        }
        await sleep(opts.pollIntervalMs);
      }
    },

    /** Returns the publishable and secret keys, creating them first if the project has none yet. */
    async ensureKeys(ref: string): Promise<SupabaseKeys> {
      const path = `/v1/projects/${encodeURIComponent(ref)}/api-keys`;
      const existing = await call<RawApiKey[]>('GET', path, undefined, { reveal: 'true' });
      const list = Array.isArray(existing) ? existing : [];

      let publishable = findKey(list, 'publishable');
      let secret = findKey(list, 'secret');

      if (!publishable) {
        const created = await call<RawApiKey>('POST', path, { type: 'publishable', name: 'default' }, { reveal: 'true' });
        publishable = created?.api_key ?? undefined;
      }
      if (!secret) {
        const created = await call<RawApiKey>(
          'POST',
          path,
          { type: 'secret', name: 'default', secret_jwt_template: { role: 'service_role' } },
          { reveal: 'true' },
        );
        secret = created?.api_key ?? undefined;
      }
      if (!publishable || !secret) {
        throw new Error(`Supabase project ${ref} did not return both a publishable and a secret key.`);
      }
      return { publishable, secret };
    },
  };
}
