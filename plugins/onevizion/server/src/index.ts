import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { redact, resolveConfig } from './config.ts';
import { buildStatus } from './status.ts';

const VERSION = '0.1.0';

const server = new McpServer({ name: 'onevizion', version: VERSION });

server.registerTool(
  'ov_status',
  {
    title: 'OneVizion status',
    description:
      'Show which OneVizion instance this project targets (from .onevizion/instance.json or the plugin default), ' +
      'whether an API token is available and where it comes from (never its value), and what is cached locally. ' +
      'Set check_auth to make one authenticated request and confirm the token works.',
    inputSchema: {
      check_auth: z.boolean().optional().describe('Make one authenticated GET to verify the token (default false).'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ check_auth }) => {
    // Re-resolve on every call so edits to instance.json / hosts.json apply without a restart.
    const cfg = resolveConfig();
    const report = await buildStatus(cfg, { checkAuth: check_auth === true });
    return { content: [{ type: 'text', text: redact(JSON.stringify(report, null, 2), cfg.token) }] };
  },
);

await server.connect(new StdioServerTransport());
