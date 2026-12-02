import { randomBytes } from 'node:crypto';
import { ProvisionError } from './errors.js';
import { defaultSleep, type FetchLike, type Sleep } from './http.js';
import { validateName } from './naming.js';
import { githubClient } from './providers/github.js';
import { supabaseClient, type SupabaseKeys } from './providers/supabase.js';
import { vercelClient, type EnvVar } from './providers/vercel.js';
import { resolveRegion } from './regions.js';
import type {
  CreateProjectInput,
  CreateProjectResult,
  PartialResources,
  StepEvent,
  StepName,
  StepRecord,
  TokenSource,
  WorkerConfig,
} from './types.js';

export interface ProvisionDeps {
  tokens: TokenSource;
  fetch: FetchLike;
  config: WorkerConfig;
  sleep?: Sleep;
  now?: () => number;
  randomPassword?: () => string;
}

export type StepListener = (event: StepEvent) => void | Promise<void>;

const defaultPassword = () => randomBytes(24).toString('base64url');

/** Builds the variables written into the hosting project. Pure, so it can be tested on its own. */
export function buildEnvVars(input: {
  supabaseUrl: string;
  keys: SupabaseKeys;
  dbPassword: string;
  publicPrefix: string;
}): EnvVar[] {
  const vars: EnvVar[] = [
    { key: 'SUPABASE_URL', value: input.supabaseUrl, secret: false },
    { key: 'SUPABASE_PUBLISHABLE_KEY', value: input.keys.publishable, secret: false },
    { key: 'SUPABASE_SECRET_KEY', value: input.keys.secret, secret: true },
    { key: 'SUPABASE_DB_PASSWORD', value: input.dbPassword, secret: true },
  ];
  if (input.publicPrefix) {
    vars.push(
      { key: `${input.publicPrefix}SUPABASE_URL`, value: input.supabaseUrl, secret: false },
      { key: `${input.publicPrefix}SUPABASE_PUBLISHABLE_KEY`, value: input.keys.publishable, secret: false },
    );
  }
  return vars;
}

/**
 * Creates repo, database and hosting project for one name and wires them together.
 *
 * Steps run in order. If one fails, a ProvisionError reports the step and what
 * already exists. Nothing is deleted automatically.
 */
export async function provisionProject(
  deps: ProvisionDeps,
  input: CreateProjectInput,
  onStep?: StepListener,
): Promise<CreateProjectResult> {
  // Validation happens before anything is created, so a bad request costs nothing.
  const { slug } = validateName(input.name);
  const region = resolveRegion(input.region, deps.config.defaultRegion);

  const { config, tokens } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const partial: PartialResources = {};
  const steps: StepRecord[] = [];

  const emit = async (event: StepEvent) => {
    try {
      await onStep?.(event);
    } catch {
      // A broken progress listener must not abort provisioning.
    }
  };

  const run = async <T>(step: StepName, fn: () => Promise<T>): Promise<T> => {
    await emit({ step, status: 'started' });
    try {
      const value = await fn();
      steps.push({ step, at: new Date(now()).toISOString() });
      await emit({ step, status: 'done' });
      return value;
    } catch (err) {
      await emit({ step, status: 'failed', detail: err instanceof Error ? err.message : String(err) });
      throw new ProvisionError(step, partial, err);
    }
  };

  const dbPassword = (deps.randomPassword ?? defaultPassword)();

  const repo = await run('github', () =>
    tokens.withToken('github', async (token) => {
      const created = await githubClient(deps.fetch, token).createRepo({
        name: slug,
        org: config.github.org,
        private: config.github.private,
        description: 'Created by project-setup-tool',
      });
      partial.github = created;
      return created;
    }),
  );

  const supabaseProject = await run('supabase-create', () =>
    tokens.withToken('supabase', async (token) => {
      const sb = supabaseClient(deps.fetch, token, { sleep, now });
      const created = await sb.createProject({
        name: slug,
        organizationSlug: config.supabase.organizationSlug,
        dbPass: dbPassword,
        regionCode: region,
      });
      partial.supabase = { ref: created.ref, url: sb.projectUrl(created.ref), region };
      return partial.supabase;
    }),
  );

  await run('supabase-ready', () =>
    tokens.withToken('supabase', (token) =>
      supabaseClient(deps.fetch, token, { sleep, now }).waitUntilHealthy(supabaseProject.ref, {
        pollIntervalMs: config.pollIntervalMs,
        timeoutMs: config.readyTimeoutMs,
      }),
    ),
  );

  const keys = await run('supabase-keys', () =>
    tokens.withToken('supabase', (token) => supabaseClient(deps.fetch, token, { sleep, now }).ensureKeys(supabaseProject.ref)),
  );

  const vercelProject = await run('vercel-project', () =>
    tokens.withToken('vercel', async (token) => {
      const created = await vercelClient(deps.fetch, token, config.vercel.teamId).createProject({
        name: slug,
        repo: repo.fullName,
        framework: input.framework !== undefined ? input.framework : config.vercel.framework,
      });
      partial.vercel = { projectId: created.id, name: created.name };
      return created;
    }),
  );

  const envVars = buildEnvVars({
    supabaseUrl: supabaseProject.url,
    keys,
    dbPassword,
    publicPrefix: config.publicEnvPrefix,
  });

  await run('vercel-env', () =>
    tokens.withToken('vercel', (token) =>
      vercelClient(deps.fetch, token, config.vercel.teamId).setEnv(vercelProject.id, envVars),
    ),
  );

  return {
    name: slug,
    region,
    github: {
      fullName: repo.fullName,
      htmlUrl: repo.htmlUrl,
      cloneUrl: repo.cloneUrl,
      defaultBranch: repo.defaultBranch,
    },
    supabase: supabaseProject,
    vercel: {
      projectId: vercelProject.id,
      url: vercelClient(deps.fetch, '', config.vercel.teamId).projectUrl(vercelProject.name),
    },
    envVarNames: envVars.map((v) => v.key),
    steps,
  };
}
