import { ValidationError } from './errors.js';
import { DEFAULT_REGION, resolveRegion } from './regions.js';
import type { WorkerConfig } from './types.js';

export type PartialWorkerConfig = {
  github?: Partial<WorkerConfig['github']>;
  supabase: { organizationSlug: string };
  vercel?: WorkerConfig['vercel'];
  defaultRegion?: string;
  publicEnvPrefix?: string;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
};

export function resolveConfig(input: PartialWorkerConfig): WorkerConfig {
  if (!input.supabase?.organizationSlug) {
    throw new ValidationError('supabase.organizationSlug is required.');
  }
  return {
    github: { private: true, ...input.github },
    supabase: input.supabase,
    vercel: input.vercel ?? {},
    defaultRegion: resolveRegion(input.defaultRegion, DEFAULT_REGION),
    publicEnvPrefix: input.publicEnvPrefix ?? '',
    pollIntervalMs: input.pollIntervalMs ?? 5_000,
    readyTimeoutMs: input.readyTimeoutMs ?? 240_000,
  };
}
