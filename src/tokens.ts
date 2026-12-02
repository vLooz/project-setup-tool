import type { Provider, TokenSource } from './types.js';

/**
 * Fixed tokens in memory. For tests and local experiments only.
 *
 * The production TokenSource reads the encrypted token from the database,
 * decrypts it with the key in Supabase Vault inside `withToken`, and drops it
 * as soon as the callback settles.
 */
export function staticTokenSource(tokens: Record<Provider, string>): TokenSource {
  return {
    async withToken(provider, fn) {
      return fn(tokens[provider]);
    },
  };
}
