export type Provider = 'github' | 'supabase' | 'vercel';

/**
 * Hands out a master token for exactly the duration of one callback.
 *
 * The real implementation decrypts the token (key in Supabase Vault) and
 * must never log it, return it, or keep it after `fn` settles. The worker
 * only ever sees tokens through this interface.
 */
export interface TokenSource {
  withToken<T>(provider: Provider, fn: (token: string) => Promise<T>): Promise<T>;
}

export interface WorkerConfig {
  github: {
    /** Create the repo in this organisation. Omit to create it under the token's own user. */
    org?: string;
    private: boolean;
  };
  supabase: {
    /** Slug of the Supabase organisation that will own new projects. */
    organizationSlug: string;
  };
  vercel: {
    /** Vercel team to create projects in. Omit for the token's personal account. */
    teamId?: string;
    /** Vercel framework preset. Omit to let Vercel decide, null for "Other". */
    framework?: string | null;
  };
  /** Supabase region code used when a request names none. */
  defaultRegion: string;
  /** Prefix for browser-exposed copies of the public Supabase values, e.g. "NEXT_PUBLIC_". Empty = none. */
  publicEnvPrefix: string;
  pollIntervalMs: number;
  /** How long to wait for the new Supabase project to become healthy. */
  readyTimeoutMs: number;
}

export interface CreateProjectInput {
  name: string;
  /** Supabase region code. Defaults to the configured default (Frankfurt). */
  region?: string;
  framework?: string | null;
}

export type StepName =
  | 'github'
  | 'supabase-create'
  | 'supabase-ready'
  | 'supabase-keys'
  | 'vercel-project'
  | 'vercel-env';

export interface StepEvent {
  step: StepName;
  status: 'started' | 'done' | 'failed';
  detail?: string;
}

export interface StepRecord {
  step: StepName;
  at: string;
}

export interface GithubRepo {
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
}

/** Whatever was already created when a run failed. Never contains secrets. */
export interface PartialResources {
  github?: GithubRepo;
  supabase?: { ref: string; url: string; region: string };
  vercel?: { projectId: string; name: string };
}

/** What goes back to Claude. Contains no tokens, keys or passwords. */
export interface CreateProjectResult {
  name: string;
  region: string;
  github: Pick<GithubRepo, 'fullName' | 'htmlUrl' | 'cloneUrl' | 'defaultBranch'>;
  supabase: { ref: string; url: string; region: string };
  vercel: { projectId: string; url: string };
  /** Names only, never values. */
  envVarNames: string[];
  steps: StepRecord[];
}
