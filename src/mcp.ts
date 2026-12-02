import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ApiError, ConflictError, LimitError, NotFoundError, ValidationError } from './errors.js';
import type { ProjectService } from './service.js';
import type { ProjectRecord } from './store.js';

/** What Claude sees about a project. No secrets exist in a record, and none are added here. */
export function describeProject(r: ProjectRecord) {
  const base = {
    id: r.id,
    name: r.name,
    status: r.status,
    region: r.region,
    createdAt: r.createdAt,
  };
  if (r.status === 'provisioning') {
    return { ...base, currentStep: r.currentStep ?? null, completedSteps: r.completedSteps };
  }
  if (r.status === 'ready' && r.result) {
    return {
      ...base,
      repository: r.result.github.htmlUrl,
      cloneUrl: r.result.github.cloneUrl,
      defaultBranch: r.result.github.defaultBranch,
      liveUrl: r.result.vercel.url,
      supabaseUrl: r.result.supabase.url,
      environmentVariables: r.result.envVarNames,
    };
  }
  return {
    ...base,
    failedStep: r.failedStep ?? null,
    error: r.error ?? null,
    alreadyCreated: r.partial ?? {},
    note: 'Nothing was deleted automatically. Created resources are listed under alreadyCreated.',
  };
}

function userMessage(err: unknown): string {
  const known = [ValidationError, ConflictError, NotFoundError, LimitError, ApiError];
  if (known.some((k) => err instanceof k)) return (err as Error).message;
  return 'Unexpected error. The failure was recorded in the audit log.';
}

async function respond(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await fn(), null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: userMessage(err) }] };
  }
}

/** Builds one MCP server bound to one authenticated actor. */
export function createMcpServer(service: ProjectService, actor: string): McpServer {
  const server = new McpServer({ name: 'project-setup', version: '0.1.0' });

  server.registerTool(
    'create_project',
    {
      title: 'Create project',
      description:
        'Sets up a new web project: a private GitHub repository, a Supabase project in Frankfurt (Germany) and a Vercel project linked to the repository, with the Supabase values already set as environment variables. ' +
        'Returns immediately with status "provisioning"; setup takes a few minutes. Call get_project_status to follow it. ' +
        'Never ask the person for tokens: they are already stored.',
      inputSchema: {
        name: z.string().min(2).max(50).describe('Project name, for example "Mail Sorter". It becomes the repository and project name in lowercase with hyphens.'),
        region: z
          .string()
          .optional()
          .describe('Supabase region code. Leave empty for Frankfurt (eu-central-1). Only European regions are allowed.'),
        framework: z
          .string()
          .optional()
          .describe('Vercel framework preset such as "nextjs" or "vite". Leave empty to let Vercel detect it.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ name, region, framework }) =>
      respond(async () => {
        const record = await service.createProject(actor, { name, region, framework });
        return { ...describeProject(record), next: 'Call get_project_status with this name to follow progress.' };
      }),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'Lists all projects this tool has set up, newest first, with their status and URLs.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => respond(async () => (await service.listProjects(actor)).map(describeProject)),
  );

  server.registerTool(
    'get_project_status',
    {
      title: 'Get project status',
      description:
        'Shows one project: while it is being set up, the current step; when ready, the repository, clone address, live URL and the names of its environment variables; when failed, which step failed and what already exists.',
      inputSchema: {
        project: z.string().min(1).max(100).describe('Project name or id.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project }) => respond(async () => describeProject(await service.getProject(actor, project))),
  );

  server.registerTool(
    'add_env_variable',
    {
      title: 'Add environment variable',
      description:
        'Adds or replaces one environment variable on a ready project\'s Vercel settings. ' +
        'Use secret=true (the default) for anything sensitive; secret values are write-only afterwards. ' +
        'Variables the setup tool manages itself (SUPABASE_*) cannot be overwritten. The value is never echoed back or logged.',
      inputSchema: {
        project: z.string().min(1).max(100).describe('Project name or id.'),
        key: z.string().min(1).max(128).describe('Variable name, for example STRIPE_API_KEY.'),
        value: z.string().min(1).max(4096).describe('Variable value.'),
        secret: z.boolean().default(true).describe('Store as a write-only secret. Defaults to true.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ project, key, value, secret }) =>
      respond(async () => ({
        ...(await service.addEnvVariable(actor, { project, key, value, secret })),
        note: 'Saved. Redeploy the project for running deployments to pick it up.',
      })),
  );

  return server;
}
