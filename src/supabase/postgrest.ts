import { ApiError } from '../errors.js';
import type { FetchLike } from '../http.js';

/**
 * Minimal PostgREST client for the tool's own Supabase project.
 * The secret key goes in the `apikey` header only (sb_secret_ keys are not JWTs, so no
 * Authorization header). It maps to the service role. Never logged, never in errors.
 */
export class PostgrestClient {
  constructor(
    private readonly fetch: FetchLike,
    private readonly baseUrl: string,
    private readonly secretKey: string,
  ) {
    if (!/^https:\/\//.test(baseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl)) {
      throw new Error('Supabase URL must use https.');
    }
    if (!secretKey) throw new Error('Supabase secret key is missing.');
  }

  async call<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts: { query?: Record<string, string>; body?: unknown; prefer?: string } = {},
  ): Promise<{ status: number; data: T }> {
    const url = new URL(this.baseUrl.replace(/\/$/, '') + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = {
      apikey: this.secretKey,
      accept: 'application/json',
      'user-agent': 'project-setup-tool',
    };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.prefer) headers.prefer = opts.prefer;

    const res = await this.fetch(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text().catch(() => '');
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text.slice(0, 500);
    }
    if (!res.ok) throw new ApiError('supabase', res.status, method, path, data);
    return { status: res.status, data: data as T };
  }

  rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return this.call<T>('POST', `/rest/v1/rpc/${fn}`, { body: args }).then((r) => r.data);
  }
}

export function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  const code = (err.body as { code?: string } | undefined)?.code;
  return err.status === 409 || code === '23505';
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
