import { ApiError } from './errors.js';
import type { Provider } from './types.js';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;

export const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface RequestOptions {
  fetch: FetchLike;
  provider: Provider;
  baseUrl: string;
  token: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  sleep?: Sleep;
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
}

/**
 * One JSON request. Only GET requests are retried (on 429/5xx); creating
 * things twice is worse than failing once.
 */
export async function request<T>(o: RequestOptions): Promise<T> {
  const url = new URL(o.baseUrl + o.path);
  for (const [key, value] of Object.entries(o.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${o.token}`,
    accept: 'application/json',
    'user-agent': 'project-setup-tool',
    ...o.headers,
  };
  let body: string | undefined;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers['content-type'] = 'application/json';
  }

  const maxAttempts = o.method === 'GET' ? 3 : 1;
  for (let attempt = 1; ; attempt++) {
    const res = await o.fetch(url.toString(), { method: o.method, headers, body });
    if (res.ok) return (await readBody(res)) as T;
    if (attempt < maxAttempts && RETRY_STATUS.has(res.status)) {
      await (o.sleep ?? defaultSleep)(500 * 2 ** (attempt - 1));
      continue;
    }
    throw new ApiError(o.provider, res.status, o.method, o.path, await readBody(res));
  }
}
