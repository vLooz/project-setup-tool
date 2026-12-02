import { NotFoundError, ValidationError } from '../errors.js';
import type { Provider, TokenSource } from '../types.js';
import type { PostgrestClient } from './postgrest.js';

const PROVIDERS: readonly Provider[] = ['github', 'supabase', 'vercel'];

/** Decrypts the master token inside each call (via Vault) and lets it go when the callback settles. Nothing is cached. */
export class SupabaseTokenSource implements TokenSource {
  constructor(private readonly db: PostgrestClient) {}

  async withToken<T>(provider: Provider, fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.db.rpc<string | null>('get_master_token', { p_provider: provider });
    if (typeof token !== 'string' || token === '') {
      throw new NotFoundError(`No ${provider} master token is stored yet. Add it in the dashboard.`);
    }
    return fn(token);
  }
}

export interface TokenStatus {
  provider: Provider;
  updatedAt: string;
  updatedBy: string;
}

/** For the dashboard: write-only. There is deliberately no way to read a token back. */
export class SupabaseTokenAdmin {
  constructor(private readonly db: PostgrestClient) {}

  async set(provider: string, token: string, actor: string): Promise<void> {
    this.assertProvider(provider);
    if (token.length < 8 || token.length > 4096 || /\s/.test(token)) {
      throw new ValidationError('That does not look like a token (8 to 4096 characters, no spaces).');
    }
    await this.db.rpc('set_master_token', { p_provider: provider, p_token: token, p_actor: actor });
  }

  async status(): Promise<TokenStatus[]> {
    const rows = await this.db.rpc<Array<{ provider: Provider; updated_at: string; updated_by: string }>>('master_token_status', {});
    return (rows ?? []).map((r) => ({ provider: r.provider, updatedAt: new Date(r.updated_at).toISOString(), updatedBy: r.updated_by }));
  }

  async remove(provider: string): Promise<boolean> {
    this.assertProvider(provider);
    return this.db.rpc<boolean>('delete_master_token', { p_provider: provider });
  }

  private assertProvider(p: string): asserts p is Provider {
    if (!PROVIDERS.includes(p as Provider)) throw new ValidationError(`Unknown provider "${p.slice(0, 20)}".`);
  }
}
