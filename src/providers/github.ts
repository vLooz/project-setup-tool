import { request, type FetchLike } from '../http.js';
import type { GithubRepo } from '../types.js';

interface RawRepo {
  name: string;
  full_name: string;
  html_url: string;
  clone_url: string;
  default_branch: string;
  owner: { login: string };
}

export function githubClient(fetch: FetchLike, token: string) {
  return {
    /** Creates an empty repo with an initial commit, so a hosting project can link to it straight away. */
    async createRepo(input: {
      name: string;
      org?: string;
      private: boolean;
      description?: string;
    }): Promise<GithubRepo> {
      const path = input.org ? `/orgs/${encodeURIComponent(input.org)}/repos` : '/user/repos';
      const repo = await request<RawRepo>({
        fetch,
        provider: 'github',
        baseUrl: 'https://api.github.com',
        token,
        method: 'POST',
        path,
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
        body: {
          name: input.name,
          private: input.private,
          auto_init: true,
          description: input.description,
        },
      });
      return {
        owner: repo.owner.login,
        name: repo.name,
        fullName: repo.full_name,
        htmlUrl: repo.html_url,
        cloneUrl: repo.clone_url,
        defaultBranch: repo.default_branch,
      };
    },
  };
}
