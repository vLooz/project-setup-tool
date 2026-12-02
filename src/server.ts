import { createHash, timingSafeEqual } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpServer } from './mcp.js';
import type { ProjectService } from './service.js';

export interface Principal {
  /** Stable identity written to the audit log, e.g. an OAuth subject or client id. */
  actor: string;
}

/** Decides who is calling. Return null to refuse. */
export type Authenticator = (req: Request) => Promise<Principal | null>;

/** Reads "Authorization: Bearer <token>" and hands the token to `verify`. */
export function bearerAuthenticator(verify: (token: string) => Promise<Principal | null>): Authenticator {
  return async (req) => {
    const header = req.headers.get('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    return match?.[1] ? verify(match[1]) : null;
  };
}

/**
 * One fixed shared secret. For local development and tests only: it has no
 * expiry, no per-session identity and no revocation. Production needs OAuth.
 */
export function staticBearerVerifier(secret: string, actor: string) {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const expected = digest(secret);
  return async (token: string): Promise<Principal | null> =>
    timingSafeEqual(digest(token), expected) ? { actor } : null;
}

/**
 * A fetch-style handler for the MCP endpoint: `(Request) => Response`.
 * Works as a Vercel route handler. Stateless: every request gets its own server,
 * so there is no session to hijack or to lose between serverless invocations.
 */
export function createMcpHandler(opts: { service: ProjectService; authenticate: Authenticator }) {
  return async (req: Request): Promise<Response> => {
    const principal = await opts.authenticate(req).catch(() => null);
    if (!principal) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer' },
      });
    }

    const server = createMcpServer(opts.service, principal.actor);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      await server.close().catch(() => undefined);
    }
  };
}
