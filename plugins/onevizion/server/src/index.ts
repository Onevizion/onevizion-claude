import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CATEGORIES, hostCacheDir } from './cache.ts';
import { redact, resolveConfig } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';
import { connectProject } from './project.ts';
import {
  CHAT_POST_MAX_CHARS,
  UPDATE_MAX_RECORDS,
  createTrackor,
  postChat,
  prepareChatPost,
  prepareCreate,
  prepareUpdate,
  readChat,
  readTrackors,
  spillIfLarge,
  updateTrackors,
} from './records.ts';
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
        .describe('Mark the instance as protected (e.g. production); future code-changing tools (component import, SQL) will refuse it.'),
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

// ---------------------------------------------------------------------------------------------
// Live data: records and chats. Generic over any instance; no tenant-specific names here.

type Ready = { cfg: ReturnType<typeof resolveConfig>; client: OvClient; host: string };

function ready(): Ready | { error: ReturnType<typeof text> & { isError: true } } {
  const cfg = resolveConfig();
  if (!cfg.url || !cfg.host) return { error: { ...text('No instance configured for this project. Run /onevizion:connect first.'), isError: true } };
  if (!cfg.token) {
    return { error: { ...text(`No API token for ${cfg.host}. Call ov_set_token so the user can enter it in the browser.`), isError: true } };
  }
  return { cfg, client: new OvClient({ url: cfg.url, token: cfg.token, timeoutMs: 60_000 }), host: cfg.host };
}

function failure(prefix: string, e: unknown, cfg: Ready['cfg']) {
  const msg = e instanceof OvHttpError && e.status === 401 ? `The instance rejected the token from ${cfg.tokenSource}.` : (e as Error).message;
  return { ...text(`${prefix}: ${msg}`, cfg.token), isError: true };
}

server.registerTool(
  'ov_trackors_read',
  {
    title: 'Read OneVizion trackor records',
    description:
      'Read live records of one trackor type from the instance (GET /api/v3/trackor_types/{type}/trackors). ' +
      'Use the trackor type NAME and field NAMES (not labels); look them up in the synced scheme ' +
      '(.onevizion/cache/<host>/scheme) when unsure. A filter is required so reads stay bounded: field filters ' +
      'such as {"TRACKOR_KEY": "1234"} or {"TRACKOR_ID": "100001"}, and/or a saved Trackor Browser filter name; ' +
      'or search conditions, for date ranges, OR and empty/not-empty tests. ' +
      'HTML memo/wiki values are converted to plain text by default. TRACKOR_ID is always returned (do not list ' +
      'it in fields); list TRACKOR_KEY in fields if you need it. Results run as the token\'s user and respect its security.',
    inputSchema: {
      trackor_type: z.string().describe('Trackor type name, e.g. "Project" (not the label).'),
      fields: z.array(z.string()).min(1).max(100).describe('Field names to return. Parent fields: "ParentType.FIELD".'),
      filters: z
        .record(z.string(), z.string())
        .optional()
        .describe('Field-name -> value filters, e.g. {"TRACKOR_KEY": "1234"} or {"STATUS_FIELD": "Open"}.'),
      saved_filter: z.string().optional().describe('Name of a Trackor Browser filter the token\'s user can see, e.g. "L:My Items".'),
      search: z
        .string()
        .optional()
        .describe(
          'Conditions instead of filters/saved_filter: equal, not_equal, greater, less, greater_or_equal, less_or_equal, ' +
            'within, is_null, is_not_null, joined with and/or and parentheses. Dates are ISO in double quotes, e.g. ' +
            'greater_or_equal(START_DATE, "2026-01-05T07:00:00") and is_null(OWNER).',
        ),
      sort: z.array(z.string()).optional().describe('Fields to sort by, each optionally suffixed ":asc" or ":desc". Must be in fields.'),
      page: z.number().int().min(1).optional().describe('Page number (default 1).'),
      per_page: z.number().int().min(1).max(500).optional().describe('Records per page (default 25, max 500).'),
      html: z.enum(['text', 'raw']).optional().describe('"text" (default) converts HTML values to plain text; "raw" keeps HTML.'),
      max_chars_per_field: z.number().int().min(100).max(500_000).optional().describe('Truncate long values (default 20000).'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => {
    const r = ready();
    if ('error' in r) return r.error;
    try {
      const result = await readTrackors(r.client, {
        trackorType: a.trackor_type,
        fields: a.fields,
        filters: a.filters,
        savedFilter: a.saved_filter,
        search: a.search,
        sort: a.sort,
        page: a.page,
        perPage: a.per_page,
        html: a.html,
        maxCharsPerField: a.max_chars_per_field,
      });
      const json = JSON.stringify(result, null, 2);
      const spilled = spillIfLarge(hostCacheDir(r.cfg.projectDir, r.host), `${a.trackor_type}-p${result.page}`, json);
      if (spilled) {
        return text(
          {
            trackor_type: result.trackor_type,
            total_count: result.total_count,
            returned: result.returned,
            written_to: spilled,
            notes: [...result.notes, `The result is ${json.length} characters, so it was written to written_to. Read that file, or ask for fewer fields/records.`],
          },
          r.cfg.token,
        );
      }
      return text(json, r.cfg.token);
    } catch (e) {
      return failure('Read failed', e, r.cfg);
    }
  },
);

server.registerTool(
  'ov_trackors_update',
  {
    title: 'Update fields on trackor records (guarded)',
    description:
      'Set the same field values on one or more records of one trackor type, as the API token\'s user ' +
      '(PUT /api/v3/trackors/{id}). Two steps, always: (1) call WITHOUT confirm_code: nothing changes; it returns the ' +
      'records\' current values, warnings and a confirm_code. (2) Show the user the records and the old and new values, get ' +
      'their explicit approval, then call again with the same arguments and the confirm_code. The code stops working if a ' +
      'record changed after the preview. Records are written one at a time and read back; the run stops at the first one ' +
      'that does not end up as expected. Rules on the instance can fire on each write, so check what they do first, and ' +
      'list the fields they should fill in expect_after. For many records, update one first, then the rest.',
    inputSchema: {
      trackor_type: z.string().describe('Trackor type name, e.g. "Project" (not the label).'),
      trackor_ids: z
        .array(z.number().int().positive())
        .min(1)
        .max(UPDATE_MAX_RECORDS)
        .describe('Numeric TRACKOR_IDs of the records (not TRACKOR_KEYs).'),
      fields: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .describe('Field-name -> new value, the same for every record. null clears a field. Drop-downs take the value text; selectors the record key.'),
      expect_after: z
        .record(z.string(), z.string())
        .optional()
        .describe('Fields a rule should set as a result, with the expected value, or "*" for any non-empty value. Checked, never written.'),
      confirm_code: z.string().optional().describe('From the preview step, only after the user approved this exact change.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (a) => {
    const r = ready();
    if ('error' in r) return r.error;
    const input = { host: r.host, trackorType: a.trackor_type, trackorIds: a.trackor_ids, fields: a.fields, expectAfter: a.expect_after };
    try {
      if (a.confirm_code === undefined) return text(await prepareUpdate(r.client, { ...input, protectedHost: r.cfg.protected }), r.cfg.token);
      const result = await updateTrackors(r.client, { ...input, confirmCode: a.confirm_code });
      return result.status === 'stopped' ? { ...text(result, r.cfg.token), isError: true } : text(result, r.cfg.token);
    } catch (e) {
      return failure('Update failed', e, r.cfg);
    }
  },
);

server.registerTool(
  'ov_trackors_create',
  {
    title: 'Create a trackor record (guarded)',
    description:
      'Create ONE record of a trackor type, linked to parent records, as the API token\'s user ' +
      '(POST /api/v3/trackor_types/{type}/trackors). Two steps, always: (1) call WITHOUT confirm_code: nothing is created; ' +
      'it finds the exact parents, checks the field names, runs duplicate_search and returns a one-time confirm_code. ' +
      '(2) Show the user the fields, parents and possible duplicates, get their explicit approval, then call again with the ' +
      'same arguments and the confirm_code. The record is read back. status "created_with_differences" means the record EXISTS ' +
      'but a value or parent is not as requested; "unknown" means it may exist. Never create again after either one. ' +
      'Rules on the instance can fire, so check what they do first. This cannot be undone here: there is no delete tool.',
    inputSchema: {
      trackor_type: z.string().describe('Trackor type name, e.g. "Project" (not the label).'),
      fields: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
        .describe('Field-name -> value. Drop-downs take the value text; selectors the record key.'),
      parents: z
        .array(z.object({ trackor_type: z.string(), key: z.string().describe('Exact TRACKOR_KEY of the parent record.') }))
        .max(10)
        .optional()
        .describe('Parent records to link it to, one per trackor type. Rules often need them, so include them here rather than later.'),
      duplicate_search: z
        .string()
        .optional()
        .describe('Search conditions (as in ov_trackors_read search) that would find an existing record like this one. Strongly recommended: also used to find the record if the answer is lost.'),
      expect_after: z
        .record(z.string(), z.string())
        .optional()
        .describe('Fields a rule should set on creation, with the expected value, or "*" for any non-empty value. Checked, never written.'),
      confirm_code: z.string().optional().describe('From the preview step, only after the user approved this exact record. Works once.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (a) => {
    const r = ready();
    if ('error' in r) return r.error;
    const input = {
      host: r.host,
      trackorType: a.trackor_type,
      fields: a.fields,
      parents: a.parents?.map((p) => ({ trackorType: p.trackor_type, key: p.key })),
      duplicateSearch: a.duplicate_search,
      expectAfter: a.expect_after,
    };
    try {
      if (a.confirm_code === undefined) return text(await prepareCreate(r.client, { ...input, protectedHost: r.cfg.protected }), r.cfg.token);
      const result = await createTrackor(r.client, { ...input, confirmCode: a.confirm_code });
      return result.status === 'unknown' ? { ...text(result, r.cfg.token), isError: true } : text(result, r.cfg.token);
    } catch (e) {
      return failure('Create failed', e, r.cfg);
    }
  },
);

server.registerTool(
  'ov_chat_read',
  {
    title: 'Read a trackor\'s chat messages',
    description:
      'Read the chat attached to a trackor (or a chat by id), newest first. Pass trackor_id (the numeric TRACKOR_ID, ' +
      'not TRACKOR_KEY) or chat_id. Use before_cursor from a previous result to page back through older messages.',
    inputSchema: {
      trackor_id: z.number().int().positive().optional().describe('Numeric TRACKOR_ID of the trackor whose chat to read.'),
      chat_id: z.number().int().positive().optional().describe('Chat id, when known or when the trackor has several chats.'),
      per_page: z.number().int().min(1).max(200).optional().describe('Messages to return (default 20, max 200).'),
      before_cursor: z.string().optional().describe('Cursor from a previous result, to read older messages.'),
      filter_text: z.string().optional().describe('Only messages containing this text (ignored with before_cursor).'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async (a) => {
    const r = ready();
    if ('error' in r) return r.error;
    try {
      const result = await readChat(r.client, {
        trackorId: a.trackor_id,
        chatId: a.chat_id,
        perPage: a.per_page,
        beforeCursor: a.before_cursor,
        filterText: a.filter_text,
      });
      return text(result, r.cfg.token);
    } catch (e) {
      return failure('Chat read failed', e, r.cfg);
    }
  },
);

server.registerTool(
  'ov_chat_post',
  {
    title: 'Post a message to a trackor\'s chat (guarded)',
    description:
      'Post a message to the chat attached to a trackor, as the API token\'s user. Two steps, always: ' +
      '(1) call WITHOUT confirm_code: nothing is posted; it returns a preview with the resolved chat_id, warnings ' +
      'and a confirm_code. (2) Show the user the exact text and target and get their explicit approval, then call ' +
      'again with the same text, chat_id and the confirm_code. Never skip step 2 or reuse a code for changed text. ' +
      `Plain text only, up to ${CHAT_POST_MAX_CHARS} characters; the text travels in the URL, so avoid "<" and SQL-like phrasing.`,
    inputSchema: {
      trackor_id: z.number().int().positive().optional().describe('Numeric TRACKOR_ID of the trackor (not TRACKOR_KEY).'),
      chat_id: z.number().int().positive().optional().describe('Chat id; required with confirm_code (use the one from the preview).'),
      text: z.string().describe('The exact message text.'),
      confirm_code: z.string().optional().describe('From the preview step, only after the user approved this exact text.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (a) => {
    const r = ready();
    if ('error' in r) return r.error;
    try {
      if (a.confirm_code === undefined) {
        const preview = await prepareChatPost(r.client, {
          host: r.host,
          trackorId: a.trackor_id,
          chatId: a.chat_id,
          text: a.text,
          protectedHost: r.cfg.protected,
        });
        return text(preview, r.cfg.token);
      }
      if (a.chat_id === undefined) return { ...text('Pass the chat_id from the preview together with confirm_code.'), isError: true };
      const result = await postChat(r.client, { host: r.host, chatId: a.chat_id, text: a.text, confirmCode: a.confirm_code });
      return text(result, r.cfg.token);
    } catch (e) {
      return failure('Chat post failed', e, r.cfg);
    }
  },
);

await server.connect(new StdioServerTransport());
