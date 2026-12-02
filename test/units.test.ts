import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.js';
import { request } from '../src/http.js';
import { slugify, validateName } from '../src/naming.js';
import { buildEnvVars } from '../src/provision.js';
import { resolveRegion } from '../src/regions.js';
import { mockFetch } from './helpers/mock.js';

describe('slugify', () => {
  it.each([
    ['My App', 'my-app'],
    ['  Müller & Söhne  ', 'muller-sohne'],
    ['Straße 2', 'strasse-2'],
    ['--already-slugged--', 'already-slugged'],
    ['Recare Test_Projekt 42', 'recare-test-projekt-42'],
  ])('%j becomes %j', (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  it('validateName returns the slug for a normal name', () => {
    expect(validateName('Mail Sorter')).toEqual({ slug: 'mail-sorter' });
  });

  it('validateName rejects non-strings', () => {
    expect(() => validateName(42)).toThrow(/string/);
  });
});

describe('resolveRegion', () => {
  it('defaults to Frankfurt', () => {
    expect(resolveRegion(undefined)).toBe('eu-central-1');
  });

  it('rejects non-European regions', () => {
    expect(() => resolveRegion('ap-southeast-1')).toThrow(/not allowed/);
  });
});

describe('buildEnvVars', () => {
  const input = {
    supabaseUrl: 'https://x.supabase.co',
    keys: { publishable: 'pub', secret: 'sec' },
    dbPassword: 'pw',
    publicPrefix: '',
  };

  it('marks only the secret key and the database password as secret', () => {
    const secrets = buildEnvVars(input).filter((v) => v.secret).map((v) => v.key);
    expect(secrets).toEqual(['SUPABASE_SECRET_KEY', 'SUPABASE_DB_PASSWORD']);
  });

  it('never prefixes the secret values', () => {
    const keys = buildEnvVars({ ...input, publicPrefix: 'VITE_' }).map((v) => v.key);
    expect(keys).toContain('VITE_SUPABASE_URL');
    expect(keys).not.toContain('VITE_SUPABASE_SECRET_KEY');
    expect(keys).not.toContain('VITE_SUPABASE_DB_PASSWORD');
  });
});

describe('request', () => {
  const base = { provider: 'github', baseUrl: 'https://api.github.com', token: 't0k' } as const;

  it('retries GET on 503 and then succeeds', async () => {
    const sleeps: number[] = [];
    const mock = mockFetch({
      'GET /thing': (_c, n) => (n < 3 ? { status: 503, json: {} } : { json: { ok: true } }),
    });
    const out = await request<{ ok: boolean }>({
      ...base,
      fetch: mock.fetch,
      method: 'GET',
      path: '/thing',
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(out.ok).toBe(true);
    expect(sleeps).toEqual([500, 1000]);
  });

  it('gives up on GET after three attempts', async () => {
    const mock = mockFetch({ 'GET /thing': () => ({ status: 503, json: { message: 'down' } }) });
    await expect(
      request({ ...base, fetch: mock.fetch, method: 'GET', path: '/thing', sleep: async () => {} }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(mock.count('GET /thing')).toBe(3);
  });

  it('never retries POST, so nothing is created twice', async () => {
    const mock = mockFetch({ 'POST /thing': () => ({ status: 503, json: {} }) });
    await expect(
      request({ ...base, fetch: mock.fetch, method: 'POST', path: '/thing', body: { a: 1 }, sleep: async () => {} }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(mock.count('POST /thing')).toBe(1);
  });

  it('keeps the token and request body out of the error', async () => {
    const mock = mockFetch({ 'POST /thing': () => ({ status: 401, json: { message: 'Bad credentials' } }) });
    const err: Error = await request({
      ...base,
      fetch: mock.fetch,
      method: 'POST',
      path: '/thing',
      body: { password: 'hunter2' },
    }).then(
      () => new Error('expected the request to fail'),
      (e: Error) => e,
    );
    expect(err.message).toBe('github POST /thing failed with 401: Bad credentials');
    expect(JSON.stringify(err.message)).not.toContain('t0k');
    expect(err.message).not.toContain('hunter2');
  });
});
