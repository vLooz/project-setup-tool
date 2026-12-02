import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { InMemoryAuditLog } from '../src/audit.js';
import { createMcpServer } from '../src/mcp.js';
import { bearerAuthenticator, createMcpHandler, staticBearerVerifier } from '../src/server.js';
import { createProjectService } from '../src/service.js';
import { InMemoryProjectStore } from '../src/store.js';
import { DB_PASSWORD, TOKENS, happyRoutes, makeDeps, mockFetch } from './helpers/mock.js';

const SECRETS = [...Object.values(TOKENS), 'sb_secret_SECRET', 'sb_publishable_PUB', DB_PASSWORD];

function stack() {
  const provider = mockFetch(happyRoutes());
  const store = new InMemoryProjectStore();
  const audit = new InMemoryAuditLog();
  const service = createProjectService({ provisionDeps: makeDeps(provider.fetch).deps, store, audit });
  return { provider, store, audit, service };
}

async function connect(service: ReturnType<typeof stack>['service'], actor = 'tester') {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(service, actor).connect(serverSide);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientSide);
  return client;
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const text = (r: unknown) => (r as ToolResult).content.map((c) => c.text ?? '').join('');
const json = (r: unknown) => JSON.parse(text(r));

describe('MCP tools', () => {
  it('offers the four tools, with read-only ones marked', async () => {
    const client = await connect(stack().service);
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(['add_env_variable', 'create_project', 'get_project_status', 'list_projects']);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.list_projects?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_project_status?.annotations?.readOnlyHint).toBe(true);
    expect(byName.create_project?.annotations?.readOnlyHint).toBe(false);
    expect(byName.create_project?.description).toContain('Frankfurt');
  });

  it('creates a project end to end and shows it as ready, without any secret', async () => {
    const { service, provider } = stack();
    const client = await connect(service);

    const created = await client.callTool({ name: 'create_project', arguments: { name: 'My App' } });
    expect(json(created)).toMatchObject({ name: 'my-app', status: 'provisioning' });

    await service.idle();
    const status = await client.callTool({ name: 'get_project_status', arguments: { project: 'My App' } });
    expect(json(status)).toMatchObject({
      status: 'ready',
      repository: 'https://github.com/felix/my-app',
      liveUrl: 'https://my-app.vercel.app',
      environmentVariables: ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY', 'SUPABASE_DB_PASSWORD'],
    });

    const list = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(json(list)).toHaveLength(1);

    for (const reply of [created, status, list]) {
      for (const secret of SECRETS) expect(text(reply)).not.toContain(secret);
    }
    // The provider mocks did receive the real values, proving the secrets only went one way.
    const env = provider.calls.find((c) => c.url.pathname === '/v10/projects/prj_123/env');
    expect(JSON.stringify(env?.body)).toContain('sb_secret_SECRET');
  });

  it('adds a variable and never echoes or logs its value', async () => {
    const { service, provider, audit } = stack();
    const client = await connect(service);
    await client.callTool({ name: 'create_project', arguments: { name: 'My App' } });
    await service.idle();

    const reply = await client.callTool({
      name: 'add_env_variable',
      arguments: { project: 'my-app', key: 'STRIPE_KEY', value: 'sk_live_VALUE' },
    });
    expect(json(reply)).toMatchObject({ project: 'my-app', key: 'STRIPE_KEY', secret: true });
    expect(text(reply)).not.toContain('sk_live_VALUE');
    expect(JSON.stringify(audit.entries)).not.toContain('sk_live_VALUE');

    const envCalls = provider.calls.filter((c) => c.url.pathname === '/v10/projects/prj_123/env');
    expect(envCalls).toHaveLength(2);
    expect(envCalls[1]?.body).toEqual([
      { key: 'STRIPE_KEY', value: 'sk_live_VALUE', type: 'sensitive', visibility: 'secret', target: ['production', 'preview'] },
    ]);
  });

  it('turns known problems into readable tool errors', async () => {
    const client = await connect(stack().service);

    const region = await client.callTool({ name: 'create_project', arguments: { name: 'My App', region: 'us-east-1' } });
    expect(region.isError).toBe(true);
    expect(text(region)).toContain('not allowed');

    const missing = await client.callTool({ name: 'get_project_status', arguments: { project: 'ghost' } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain('No project found');
  });

  it('hides the details of unexpected errors', async () => {
    const ctx = stack();
    ctx.store.list = async () => {
      throw new Error('connection string postgres://user:hunter2@db');
    };
    const client = await connect(ctx.service);

    const reply = await client.callTool({ name: 'list_projects', arguments: {} });
    expect(reply.isError).toBe(true);
    expect(text(reply)).not.toContain('hunter2');
    expect(text(reply)).toContain('audit log');
  });

  it('records the actor the server was bound to', async () => {
    const ctx = stack();
    const client = await connect(ctx.service, 'claude-voice');
    await client.callTool({ name: 'list_projects', arguments: {} });
    expect(ctx.audit.entries.at(-1)).toMatchObject({ actor: 'claude-voice', action: 'list_projects' });
  });
});

describe('HTTP endpoint', () => {
  const SECRET = 'local-dev-secret';

  function endpoint() {
    const ctx = stack();
    const handler = createMcpHandler({
      service: ctx.service,
      authenticate: bearerAuthenticator(staticBearerVerifier(SECRET, 'claude-session')),
    });
    return { ...ctx, handler };
  }

  const rpc = (headers: Record<string, string> = {}) =>
    new Request('https://tool.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

  it.each([
    ['no Authorization header', {}],
    ['a wrong token', { authorization: 'Bearer wrong' }],
    ['a non-bearer scheme', { authorization: `Basic ${SECRET}` }],
    ['an empty token', { authorization: 'Bearer ' }],
  ])('answers 401 for %s', async (_label, headers) => {
    const { handler } = endpoint();
    const res = await handler(rpc(headers));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('answers 401 when the authenticator itself throws', async () => {
    const { service } = stack();
    const handler = createMcpHandler({
      service,
      authenticate: async () => {
        throw new Error('verifier down');
      },
    });
    expect((await handler(rpc({ authorization: 'Bearer x' }))).status).toBe(401);
  });

  it('serves a real MCP client that sends the right token', async () => {
    const { handler, audit, service } = endpoint();
    const transport = new StreamableHTTPClientTransport(new URL('https://tool.example/mcp'), {
      fetch: (url, init) => handler(new Request(url, init)),
      requestInit: { headers: { authorization: `Bearer ${SECRET}` } },
    });
    const client = new Client({ name: 'http-client', version: '1.0.0' });
    await client.connect(transport);

    const { tools } = await client.listTools();
    expect(tools).toHaveLength(4);

    const created = await client.callTool({ name: 'create_project', arguments: { name: 'Over Http' } });
    expect(json(created)).toMatchObject({ name: 'over-http', status: 'provisioning' });
    await service.idle();

    expect(audit.entries.filter((e) => e.action === 'create_project')[0]?.actor).toBe('claude-session');
    await client.close();
  });
});
