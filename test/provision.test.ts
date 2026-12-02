import { describe, expect, it } from 'vitest';
import { ApiError, ProvisionError, ValidationError } from '../src/errors.js';
import { provisionProject } from '../src/provision.js';
import type { StepEvent } from '../src/types.js';
import { DB_PASSWORD, REF, TOKENS, happyRoutes, makeDeps, mockFetch } from './helpers/mock.js';

describe('provisionProject: happy path', () => {
  it('creates repo, database and hosting project in order', async () => {
    const mock = mockFetch(happyRoutes());
    const { deps } = makeDeps(mock.fetch);

    const result = await provisionProject(deps, { name: 'My App' });

    expect(mock.keys().filter((k) => !k.includes('GET /v1/projects/abc'))).toEqual([
      'POST /user/repos',
      'POST /v1/projects',
      'POST /v11/projects',
      'POST /v10/projects/prj_123/env',
    ]);
    expect(result).toMatchObject({
      name: 'my-app',
      region: 'eu-central-1',
      github: { fullName: 'felix/my-app', cloneUrl: 'https://github.com/felix/my-app.git' },
      supabase: { ref: REF, url: `https://${REF}.supabase.co` },
      vercel: { projectId: 'prj_123', url: 'https://my-app.vercel.app' },
    });
    expect(result.steps.map((s) => s.step)).toEqual([
      'github',
      'supabase-create',
      'supabase-ready',
      'supabase-keys',
      'vercel-project',
      'vercel-env',
    ]);
  });

  it('creates the Supabase project in Frankfurt by default', async () => {
    const mock = mockFetch(happyRoutes());
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });

    const create = mock.calls.find((c) => c.method === 'POST' && c.url.pathname === '/v1/projects');
    expect(create?.body).toMatchObject({
      name: 'my-app',
      organization_slug: 'my-org',
      db_pass: DB_PASSWORD,
      region_selection: { type: 'specific', code: 'eu-central-1' },
    });
  });

  it('links the Vercel project to the new repo', async () => {
    const mock = mockFetch(happyRoutes());
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });

    const create = mock.calls.find((c) => c.url.pathname === '/v11/projects');
    expect(create?.body).toEqual({ name: 'my-app', gitRepository: { type: 'github', repo: 'felix/my-app' } });
  });

  it('writes public values as config and secrets as sensitive, never to development', async () => {
    const mock = mockFetch(happyRoutes());
    const result = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });

    const env = mock.calls.find((c) => c.url.pathname === '/v10/projects/prj_123/env');
    const byKey = Object.fromEntries(env!.body.map((v: { key: string }) => [v.key, v]));

    expect(byKey.SUPABASE_URL).toMatchObject({ visibility: 'config', target: ['production', 'preview', 'development'] });
    expect(byKey.SUPABASE_PUBLISHABLE_KEY).toMatchObject({ value: 'sb_publishable_PUB', visibility: 'config' });
    expect(byKey.SUPABASE_SECRET_KEY).toMatchObject({
      value: 'sb_secret_SECRET',
      type: 'sensitive',
      visibility: 'secret',
      target: ['production', 'preview'],
    });
    expect(byKey.SUPABASE_DB_PASSWORD).toMatchObject({ value: DB_PASSWORD, type: 'sensitive' });
    expect(env!.url.searchParams.get('upsert')).toBe('true');
    expect(result.envVarNames).toEqual([
      'SUPABASE_URL',
      'SUPABASE_PUBLISHABLE_KEY',
      'SUPABASE_SECRET_KEY',
      'SUPABASE_DB_PASSWORD',
    ]);
  });

  it('adds browser-exposed copies when a public prefix is configured', async () => {
    const mock = mockFetch(happyRoutes());
    const { deps } = makeDeps(mock.fetch, { publicEnvPrefix: 'NEXT_PUBLIC_' });
    const result = await provisionProject(deps, { name: 'My App' });

    expect(result.envVarNames).toContain('NEXT_PUBLIC_SUPABASE_URL');
    expect(result.envVarNames).toContain('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY');
    expect(result.envVarNames).not.toContain('NEXT_PUBLIC_SUPABASE_SECRET_KEY');
  });

  it('uses the organisation and team endpoints when configured', async () => {
    const mock = mockFetch(
      happyRoutes({
        'POST /orgs/acme/repos': () => ({
          status: 201,
          json: {
            name: 'my-app',
            full_name: 'acme/my-app',
            html_url: 'https://github.com/acme/my-app',
            clone_url: 'https://github.com/acme/my-app.git',
            default_branch: 'main',
            owner: { login: 'acme' },
          },
        }),
      }),
    );
    const { deps } = makeDeps(mock.fetch, { github: { org: 'acme' }, vercel: { teamId: 'team_9' } });
    await provisionProject(deps, { name: 'My App' });

    expect(mock.keys()[0]).toBe('POST /orgs/acme/repos');
    const vercelCall = mock.calls.find((c) => c.url.pathname === '/v11/projects');
    expect(vercelCall?.url.searchParams.get('teamId')).toBe('team_9');
    expect(vercelCall?.body.gitRepository.repo).toBe('acme/my-app');
  });

  it('passes a framework override through to Vercel', async () => {
    const mock = mockFetch(happyRoutes());
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App', framework: 'vite' });
    const create = mock.calls.find((c) => c.url.pathname === '/v11/projects');
    expect(create?.body.framework).toBe('vite');
  });
});

describe('provisionProject: Supabase readiness and keys', () => {
  it('polls until the project is healthy', async () => {
    const mock = mockFetch(happyRoutes());
    const { deps, sleeps } = makeDeps(mock.fetch);
    await provisionProject(deps, { name: 'My App' });

    expect(mock.count(`GET /v1/projects/${REF}`)).toBe(3);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('creates the keys when the project has none yet', async () => {
    const mock = mockFetch(
      happyRoutes({
        [`GET /v1/projects/${REF}/api-keys`]: () => ({ json: [{ type: 'legacy', name: 'anon', api_key: 'eyJ.legacy' }] }),
        [`POST /v1/projects/${REF}/api-keys`]: (call) => ({
          status: 201,
          json:
            call.body.type === 'publishable'
              ? { type: 'publishable', api_key: 'sb_publishable_NEW' }
              : { type: 'secret', api_key: 'sb_secret_NEW' },
        }),
      }),
    );
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });

    const posts = mock.calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/api-keys'));
    expect(posts.map((p) => p.body.type)).toEqual(['publishable', 'secret']);
    expect(posts[1]?.body.secret_jwt_template).toEqual({ role: 'service_role' });
    const env = mock.calls.find((c) => c.url.pathname === '/v10/projects/prj_123/env');
    expect(env?.body.find((v: { key: string }) => v.key === 'SUPABASE_SECRET_KEY').value).toBe('sb_secret_NEW');
  });

  it('reports progress for every step', async () => {
    const mock = mockFetch(happyRoutes());
    const events: StepEvent[] = [];
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }, (e) => {
      events.push(e);
    });
    expect(events.filter((e) => e.status === 'started')).toHaveLength(6);
    expect(events.filter((e) => e.status === 'done')).toHaveLength(6);
  });

  it('keeps going when the progress listener throws', async () => {
    const mock = mockFetch(happyRoutes());
    const result = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }, () => {
      throw new Error('listener broke');
    });
    expect(result.vercel.projectId).toBe('prj_123');
  });
});

describe('provisionProject: failures', () => {
  it('stops at GitHub when the repo name is taken, and creates nothing else', async () => {
    const mock = mockFetch(
      happyRoutes({
        'POST /user/repos': () => ({ status: 422, json: { message: 'name already exists on this account' } }),
      }),
    );
    const err = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }).catch((e) => e);

    expect(err).toBeInstanceOf(ProvisionError);
    expect(err.step).toBe('github');
    expect(err.partial).toEqual({});
    expect(err.cause).toBeInstanceOf(ApiError);
    expect(err.message).toContain('name already exists');
    expect(mock.keys()).toEqual(['POST /user/repos']);
  });

  it('times out when Supabase never becomes healthy, and reports what exists', async () => {
    const mock = mockFetch(happyRoutes({ [`GET /v1/projects/${REF}`]: () => ({ json: { ref: REF, status: 'COMING_UP' } }) }));
    const { deps } = makeDeps(mock.fetch, { readyTimeoutMs: 20_000, pollIntervalMs: 5_000 });
    const err = await provisionProject(deps, { name: 'My App' }).catch((e) => e);

    expect(err).toBeInstanceOf(ProvisionError);
    expect(err.step).toBe('supabase-ready');
    expect(err.partial.github?.fullName).toBe('felix/my-app');
    expect(err.partial.supabase?.ref).toBe(REF);
    expect(err.partial.vercel).toBeUndefined();
    expect(mock.keys()).not.toContain('POST /v11/projects');
  });

  it('fails clearly when Supabase reports INIT_FAILED', async () => {
    const mock = mockFetch(happyRoutes({ [`GET /v1/projects/${REF}`]: () => ({ json: { ref: REF, status: 'INIT_FAILED' } }) }));
    const err = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }).catch((e) => e);
    expect(err.step).toBe('supabase-ready');
    expect(err.message).toContain('INIT_FAILED');
  });

  it('reports the Vercel project when the environment variables are rejected, naming keys only', async () => {
    const mock = mockFetch(
      happyRoutes({
        'POST /v10/projects/prj_123/env': () => ({
          json: { created: [], failed: [{ error: { key: 'SUPABASE_SECRET_KEY', message: 'bad value' } }] },
        }),
      }),
    );
    const err = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }).catch((e) => e);

    expect(err.step).toBe('vercel-env');
    expect(err.partial.vercel).toEqual({ projectId: 'prj_123', name: 'my-app' });
    expect(err.message).toContain('SUPABASE_SECRET_KEY');
    expect(err.message).not.toContain('sb_secret_SECRET');
  });

  it('turns a Vercel auth failure into a failed vercel-project step', async () => {
    const mock = mockFetch(happyRoutes({ 'POST /v11/projects': () => ({ status: 403, json: { error: { message: 'Not authorized' } } }) }));
    const err = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }).catch((e) => e);
    expect(err.step).toBe('vercel-project');
    expect(err.partial.supabase?.ref).toBe(REF);
  });
});

describe('provisionProject: validation', () => {
  it.each([
    ['', 'empty'],
    ['a', 'too short'],
    ['!!!', 'no usable characters'],
    ['x'.repeat(60), 'too long'],
  ])('rejects the name %j (%s) before calling any API', async (name) => {
    const mock = mockFetch(happyRoutes());
    await expect(provisionProject(makeDeps(mock.fetch).deps, { name })).rejects.toBeInstanceOf(ValidationError);
    expect(mock.calls).toHaveLength(0);
  });

  it('rejects regions outside Europe before calling any API', async () => {
    const mock = mockFetch(happyRoutes());
    await expect(
      provisionProject(makeDeps(mock.fetch).deps, { name: 'My App', region: 'us-east-1' }),
    ).rejects.toThrow(/not allowed/);
    expect(mock.calls).toHaveLength(0);
  });

  it('accepts another European region on request', async () => {
    const mock = mockFetch(happyRoutes());
    const result = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App', region: 'eu-west-3' });
    expect(result.region).toBe('eu-west-3');
    const create = mock.calls.find((c) => c.method === 'POST' && c.url.pathname === '/v1/projects');
    expect(create?.body.region_selection.code).toBe('eu-west-3');
  });
});

describe('provisionProject: secrets stay inside', () => {
  it('sends each token only to its own provider', async () => {
    const mock = mockFetch(happyRoutes());
    await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });

    const hostToken: Record<string, string> = {
      'api.github.com': TOKENS.github,
      'api.supabase.com': TOKENS.supabase,
      'api.vercel.com': TOKENS.vercel,
    };
    for (const call of mock.calls) {
      expect(call.headers.authorization).toBe(`Bearer ${hostToken[call.url.host]}`);
    }
  });

  it('returns no token, key or password to the caller', async () => {
    const mock = mockFetch(happyRoutes());
    const result = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' });
    const json = JSON.stringify(result);

    for (const secret of [...Object.values(TOKENS), 'sb_secret_SECRET', 'sb_publishable_PUB', DB_PASSWORD]) {
      expect(json).not.toContain(secret);
    }
  });

  it('keeps tokens out of error messages and progress events', async () => {
    const mock = mockFetch(happyRoutes({ 'POST /v11/projects': () => ({ status: 500, json: { message: 'boom' } }) }));
    const events: StepEvent[] = [];
    const err = await provisionProject(makeDeps(mock.fetch).deps, { name: 'My App' }, (e) => {
      events.push(e);
    }).catch((e) => e);

    const blob = JSON.stringify([err.message, String(err.cause), events]);
    for (const secret of [...Object.values(TOKENS), 'sb_secret_SECRET', DB_PASSWORD]) {
      expect(blob).not.toContain(secret);
    }
  });
});
