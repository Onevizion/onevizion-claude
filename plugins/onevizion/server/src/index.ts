import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CATEGORIES } from './cache.ts';
import { redact, resolveConfig } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';
import { connectProject } from './project.ts';
import { buildStatus } from './status.ts';
import { syncAll } from './sync.ts';
import { openBrowser, startTokenPage, type TokenPage } from './token-page.ts';
import { saveToken, verifyToken } from './token-store.ts';

declare const __OV_VERSION__: string;
const VERSION = typeof __OV_VERSION__ === 'string' ? __OV_VERSION__ : '0.0.0-dev';

// set-token.mjs is bundled next to this file; users run it in their own terminal.
const SET_TOKEN_COMMAND = `node "${join(dirname(fileURLToPath(import.meta.url)), 'set-token.mjs')}"`;

const server = new McpServer({ name: 'onevizion', version: VERSION });

const text = (value: unknown, token: string | null = null) => ({
  content: [{ type: 'text' as const, text: redact(typeof value === 'string' ? value : JSON.stringify(value, null, 2), token) }],
});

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
    const report = await buildStatus(cfg, { checkAuth: check_auth === true, setTokenCommand: SET_TOKEN_COMMAND });
    return text(report, cfg.token);
  },
);

server.registerTool(
  'ov_connect',
  {
    title: 'Connect this project to a OneVizion instance',
    description:
      'Point the current project at a OneVizion instance: writes .onevizion/instance.json (URL only, meant to be ' +
      'committed), makes the local cache git-ignored, and reports whether an API token is available for that host. ' +
      'Never pass a token to this tool; tokens are stored by the user outside the chat.',
    inputSchema: {
      url: z.string().describe('Instance URL, e.g. https://yourinstance.onevizion.com'),
      protected: z
        .boolean()
        .optional()
        .describe('Mark the instance as protected (e.g. production); future write tools will refuse it.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ url, protected: isProtected }) => {
    const projectDir = resolveConfig().projectDir;
    let result;
    try {
      result = connectProject(projectDir, url, isProtected);
    } catch (e) {
      return { ...text(`Not connected: ${(e as Error).message}`), isError: true };
    }
    const cfg = resolveConfig();
    const status = await buildStatus(cfg, { checkAuth: false, setTokenCommand: SET_TOKEN_COMMAND });
    return text(
      {
        connected: result,
        token: status.token,
        ...(status.token.available ? {} : { next: 'Call ov_set_token to collect the token in the browser.', fallback_command: `${SET_TOKEN_COMMAND} ${result.host}` }),
        warnings: status.warnings,
        next_steps: status.next_steps,
      },
      cfg.token,
    );
  },
);

let activePage: TokenPage | null = null;

server.registerTool(
  'ov_set_token',
  {
    title: 'Ask the user for their OneVizion API token',
    description:
      "Open a one-time page in the user's browser where they paste the API token for this project's instance. " +
      'The page verifies it and saves it locally; the token never passes through Claude. Waits up to wait_seconds ' +
      'for the user to finish. Tell the user a browser page is opening before calling this.',
    inputSchema: {
      wait_seconds: z.number().int().min(0).max(300).optional().describe('How long to wait for the user (default 120).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ wait_seconds }) => {
    const cfg = resolveConfig();
    if (!cfg.url || !cfg.host) return { ...text('No instance configured for this project. Call ov_connect first.'), isError: true };
    const { url, host } = cfg;

    activePage?.close();
    const page = await startTokenPage({
      host,
      url,
      verify: (token) => verifyToken(url, token),
      save: (token) => saveToken(host, token),
    });
    activePage = page;
    const opened = openBrowser(page.pageUrl);

    const waitMs = (wait_seconds ?? 120) * 1000;
    const result = await Promise.race([
      page.outcome,
      new Promise<null>((r) => setTimeout(() => r(null), waitMs).unref()),
    ]);
    const fallback = `${SET_TOKEN_COMMAND} ${host}`;

    if (result?.status === 'saved') {
      const after = resolveConfig();
      return text({
        saved: true,
        host,
        detail: `Verified against ${host} (${result.trackorTypes} trackor types).`,
        stored_in: result.storedIn,
        ...(after.tokenSource !== 'hosts.json'
          ? { warning: `A token from ${after.tokenSource} takes precedence over the one just saved (env ${after.tokenEnvVar}).` }
          : {}),
      });
    }
    if (result === null) {
      return text({
        saved: false,
        page_url: page.pageUrl,
        browser_opened: opened,
        message:
          'The page is still open (for up to 10 minutes). Ask the user to finish there, or to open page_url if no ' +
          'browser window appeared, then call ov_status with check_auth.',
        fallback_command: fallback,
      });
    }
    return text({
      saved: false,
      message: result.status === 'expired' ? 'The page expired.' : 'The page was closed after too many failed attempts.',
      fallback_command: fallback,
    });
  },
);

server.registerTool(
  'ov_sync',
  {
    title: 'Sync OneVizion artifacts',
    description:
      "Download the instance's artifacts into .onevizion/cache/<host>/ for searching and reading: " +
      'ddl (Oracle tables, views, types, package specs, util package bodies), scheme (trackor types and their ' +
      'fields), apidefinition (REST API v3 OpenAPI spec split per path), components (this instance\'s own DB ' +
      'packages, rules, reports and menu-app widgets, with index.json files per type). Replaces each category ' +
      'atomically. Can take a few minutes. Does not change anything on the instance.',
    inputSchema: {
      categories: z
        .array(z.enum(['ddl', 'scheme', 'apidefinition', 'components']))
        .optional()
        .describe('Categories to refresh (default: all).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ categories }) => {
    const cfg = resolveConfig();
    if (!cfg.url || !cfg.host) return { ...text('No instance configured for this project. Run /onevizion:connect first.'), isError: true };
    if (!cfg.token) {
      return {
        ...text(`No API token for ${cfg.host}. The user can store one by running in their own terminal: ${SET_TOKEN_COMMAND} ${cfg.host}`),
        isError: true,
      };
    }
    try {
      const out = await syncAll({
        client: new OvClient({ url: cfg.url, token: cfg.token }),
        projectDir: cfg.projectDir,
        url: cfg.url,
        host: cfg.host,
        pluginVersion: VERSION,
        categories: categories?.length ? categories : CATEGORIES,
      });
      return text({ cache_dir: out.cache_dir, results: out.results }, cfg.token);
    } catch (e) {
      const msg = e instanceof OvHttpError && e.status === 401 ? `The instance rejected the token from ${cfg.tokenSource}.` : (e as Error).message;
      return { ...text(`Sync failed: ${msg}`, cfg.token), isError: true };
    }
  },
);

await server.connect(new StdioServerTransport());
