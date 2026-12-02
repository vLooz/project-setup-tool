import { request, type FetchLike } from '../http.js';

const BASE_URL = 'https://api.vercel.com';

export interface EnvVar {
  key: string;
  value: string;
  /** Secret values are write-only after saving and are not exposed to the development environment. */
  secret: boolean;
}

interface RawProject {
  id: string;
  name: string;
}

interface RawEnvResponse {
  created?: unknown;
  failed?: Array<{ error?: { key?: string; message?: string } }>;
}

export function vercelClient(fetch: FetchLike, token: string, teamId?: string) {
  const call = <T>(method: 'POST', path: string, body: unknown, query?: Record<string, string>) =>
    request<T>({
      fetch,
      provider: 'vercel',
      baseUrl: BASE_URL,
      token,
      method,
      path,
      body,
      query: { teamId, ...query },
    });

  return {
    /** Creates the project and links it to the GitHub repo, so every push deploys. */
    async createProject(input: { name: string; repo: string; framework?: string | null }): Promise<RawProject> {
      return call<RawProject>('POST', '/v11/projects', {
        name: input.name,
        gitRepository: { type: 'github', repo: input.repo },
        ...(input.framework !== undefined ? { framework: input.framework } : {}),
      });
    },

    projectUrl: (name: string) => `https://${name}.vercel.app`,

    async setEnv(projectId: string, vars: EnvVar[]): Promise<void> {
      const body = vars.map((v) =>
        v.secret
          ? {
              key: v.key,
              value: v.value,
              type: 'sensitive',
              visibility: 'secret',
              target: ['production', 'preview'],
            }
          : {
              key: v.key,
              value: v.value,
              type: 'encrypted',
              visibility: 'config',
              target: ['production', 'preview', 'development'],
            },
      );
      const res = await call<RawEnvResponse>('POST', `/v10/projects/${encodeURIComponent(projectId)}/env`, body, {
        upsert: 'true',
      });
      const failed = res?.failed ?? [];
      if (failed.length > 0) {
        // Report names only. Values never go into an error message.
        const keys = failed.map((f) => f.error?.key ?? 'unknown').join(', ');
        throw new Error(`Vercel rejected ${failed.length} environment variable(s): ${keys}`);
      }
    },
  };
}
