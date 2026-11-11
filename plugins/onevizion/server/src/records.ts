// Generic record and chat access for any OneVizion instance:
//   readTrackors      GET  /api/v3/trackor_types/{type}/trackors
//   readChat          GET  /api/v3/chats?trackor_id=…  +  GET /api/v3/chats/{id}/messages
//   prepare/postChat  POST /api/v3/chats/{id}/messages   (guarded: preview -> confirm_code -> post)
//
// Nothing here knows about any particular tenant's trackor types or fields.

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OvClient, OvHttpError, type QueryParams } from './http.ts';

/** Field and trackor type names: letters, digits, underscore; parent fields use "Type.FIELD". */
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)?$/;

export function assertName(kind: string, name: string): void {
  if (!NAME_RE.test(name)) throw new Error(`Invalid ${kind} name: ${JSON.stringify(name)}`);
}

// ---------------------------------------------------------------------------------------------
// HTML -> plain text. Memo and wiki fields come back as HTML; plain text is far cheaper to read.

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function looksLikeHtml(s: string): boolean {
  return /<\/?[a-zA-Z][^>]*>/.test(s) || /&(#\d+|#x[0-9a-f]+|[a-z]+);/i.test(s);
}

export function htmlToText(html: string): string {
  let s = html
    .replace(/\r\n?/g, '\n')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    // A line break written both ways ("\r<br/>" or "<br>\n") counts once.
    .replace(/\n?<br\s*\/?>[ \t]*\n?/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|tr|h[1-6]|blockquote|pre|table|ul|ol)>/gi, '\n')
    .replace(/<(p|div|tr|h[1-6]|blockquote|pre|table)[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '');
  s = s.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function shapeValue(v: unknown, html: 'text' | 'raw', maxChars: number, notes: Set<string>, field: string): unknown {
  if (typeof v !== 'string') return v;
  let s = html === 'text' ? (looksLikeHtml(v) ? htmlToText(v) : v.replace(/\r\n?/g, '\n')) : v;
  if (s.length > maxChars) {
    notes.add(`${field} truncated to ${maxChars} characters; raise max_chars_per_field to see more.`);
    s = `${s.slice(0, maxChars)}…[truncated, ${s.length} chars total]`;
  }
  return s;
}

// ---------------------------------------------------------------------------------------------
// Trackor reads

export interface ReadTrackorsInput {
  trackorType: string;
  fields: string[];
  filters?: Record<string, string>;
  /** Name of a saved Trackor Browser filter the token's user can see, e.g. "L:My Open Items". */
  savedFilter?: string;
  sort?: string[];
  page?: number;
  perPage?: number;
  html?: 'text' | 'raw';
  maxCharsPerField?: number;
}

export interface ReadTrackorsResult {
  trackor_type: string;
  total_count: number | null;
  page: number;
  per_page: number;
  returned: number;
  records: Array<Record<string, unknown>>;
  notes: string[];
}

export const READ_DEFAULT_PER_PAGE = 25;
export const READ_MAX_PER_PAGE = 500;
export const DEFAULT_MAX_CHARS_PER_FIELD = 20_000;

export async function readTrackors(client: OvClient, input: ReadTrackorsInput): Promise<ReadTrackorsResult> {
  assertName('trackor type', input.trackorType);
  if (!input.fields.length) throw new Error('List at least one field in fields.');
  for (const f of input.fields) assertName('field', f);
  if (input.fields.some((f) => f.toUpperCase() === 'TRACKOR_ID')) {
    throw new Error('Do not list TRACKOR_ID in fields: the instance returns 404 for it, and every record includes it anyway.');
  }
  const filters = input.filters ?? {};
  for (const k of Object.keys(filters)) assertName('filter field', k);
  if (!Object.keys(filters).length && !input.savedFilter) {
    throw new Error('Give at least one filter (e.g. {"TRACKOR_KEY": "123"}) or a saved_filter, so the read is bounded.');
  }
  for (const s of input.sort ?? []) {
    const [name, dir, extra] = s.split(':');
    assertName('sort field', name);
    if (extra !== undefined || (dir !== undefined && dir !== 'asc' && dir !== 'desc')) throw new Error(`Invalid sort: ${s}`);
  }

  const page = Math.max(1, Math.floor(input.page ?? 1));
  const perPage = Math.min(READ_MAX_PER_PAGE, Math.max(1, Math.floor(input.perPage ?? READ_DEFAULT_PER_PAGE)));
  const query: QueryParams = [['fields', input.fields.join(',')]];
  if (input.savedFilter) query.push(['filter', input.savedFilter]);
  for (const [k, v] of Object.entries(filters)) query.push([k, String(v)]);
  if (input.sort?.length) query.push(['sort', input.sort.join(',')]);
  query.push(['page', String(page)], ['per_page', String(perPage)]);

  const { body, headers } = await client.getJsonWithHeaders(
    `/api/v3/trackor_types/${encodeURIComponent(input.trackorType)}/trackors`,
    query,
  );
  if (!Array.isArray(body)) throw new Error('Unexpected response: expected a JSON array of trackors.');

  const notes = new Set<string>();
  const html = input.html ?? 'text';
  const maxChars = input.maxCharsPerField ?? DEFAULT_MAX_CHARS_PER_FIELD;
  const records = body.map((rec) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec as Record<string, unknown>)) out[k] = shapeValue(v, html, maxChars, notes, k);
    return out;
  });
  const totalHeader = headers.get('x-total-count');
  const total = totalHeader !== null && totalHeader !== '' && Number.isFinite(Number(totalHeader)) ? Number(totalHeader) : null;
  if (total !== null && total > page * perPage) notes.add(`More records exist: ${total} in total. Ask for page ${page + 1}.`);
  return {
    trackor_type: input.trackorType,
    total_count: total,
    page,
    per_page: perPage,
    returned: records.length,
    records,
    notes: [...notes],
  };
}

/**
 * Large results go to a file in the project's (git-ignored) cache instead of the conversation.
 * Returns the path, or null when the result is small enough to return inline.
 */
export const INLINE_LIMIT_CHARS = 60_000;

export function spillIfLarge(hostDir: string, label: string, json: string): string | null {
  if (json.length <= INLINE_LIMIT_CHARS) return null;
  const dir = join(hostDir, 'reads');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(dir, `${label.replace(/[^A-Za-z0-9_-]/g, '_')}-${stamp}.json`);
  writeFileSync(path, json);
  return path;
}

// ---------------------------------------------------------------------------------------------
// Chats

export interface Chat {
  chat_id: number;
  name?: string;
  chat_type?: string;
  trackor_id?: number;
  task_id?: number;
}

export async function findChats(client: OvClient, trackorId: number): Promise<Chat[]> {
  const body = await client.getJson('/api/v3/chats', [['trackor_id', String(trackorId)]]);
  if (!Array.isArray(body)) throw new Error('Unexpected response from /api/v3/chats: expected an array.');
  return body as Chat[];
}

/** Picks the one chat to use, or explains why it can't. */
export async function resolveChatId(client: OvClient, trackorId?: number, chatId?: number): Promise<{ chatId: number; chats: Chat[] }> {
  if (chatId !== undefined) return { chatId, chats: [] };
  if (trackorId === undefined) throw new Error('Give trackor_id or chat_id.');
  const chats = await findChats(client, trackorId);
  if (chats.length === 0) throw new Error(`Trackor ${trackorId} has no chat (or the token's user can't see it).`);
  if (chats.length > 1) {
    const list = chats.map((c) => `${c.chat_id}${c.name ? ` (${c.name})` : ''}`).join(', ');
    throw new Error(`Trackor ${trackorId} has ${chats.length} chats: ${list}. Pass chat_id to pick one.`);
  }
  return { chatId: chats[0].chat_id, chats };
}

export interface ChatMessageOut {
  chat_message_id: number;
  ts?: string;
  user_name?: string;
  text: string;
  quoted_text?: string;
  files?: number;
}

export interface ReadChatResult {
  chat_id: number;
  total_count: number | null;
  returned: number;
  messages: ChatMessageOut[];
  before_cursor?: string;
  has_before?: boolean;
  notes: string[];
}

export const CHAT_DEFAULT_PER_PAGE = 20;
export const CHAT_MAX_PER_PAGE = 200;

export async function readChat(
  client: OvClient,
  input: { trackorId?: number; chatId?: number; perPage?: number; beforeCursor?: string; filterText?: string },
): Promise<ReadChatResult> {
  const { chatId } = await resolveChatId(client, input.trackorId, input.chatId);
  const perPage = Math.min(CHAT_MAX_PER_PAGE, Math.max(1, Math.floor(input.perPage ?? CHAT_DEFAULT_PER_PAGE)));
  const query: QueryParams = [['per_page', String(perPage)]];
  if (input.beforeCursor) query.push(['before_cursor', input.beforeCursor]);
  else if (input.filterText) query.push(['filter_text', input.filterText]);
  const body = (await client.getJson(`/api/v3/chats/${chatId}/messages`, query)) as {
    data?: Array<Record<string, unknown>>;
    total_count?: number;
    before_cursor?: string;
    hasBefore?: boolean;
  };
  if (!body || !Array.isArray(body.data)) throw new Error('Unexpected response: expected {data: [...]} of chat messages.');
  const notes = new Set<string>();
  const messages: ChatMessageOut[] = body.data.map((m) => {
    const out: ChatMessageOut = {
      chat_message_id: Number(m.chat_message_id),
      ts: m.ts as string | undefined,
      user_name: m.user_name as string | undefined,
      text: shapeValue(String(m.text ?? ''), 'text', DEFAULT_MAX_CHARS_PER_FIELD, notes, 'text') as string,
    };
    if (typeof m.quoted_text === 'string' && m.quoted_text) out.quoted_text = shapeValue(m.quoted_text, 'text', 2000, notes, 'quoted_text') as string;
    if (Array.isArray(m.files) && m.files.length) out.files = m.files.length;
    return out;
  });
  if (body.hasBefore) notes.add('Older messages exist: pass before_cursor to read them.');
  return {
    chat_id: chatId,
    total_count: typeof body.total_count === 'number' ? body.total_count : null,
    returned: messages.length,
    messages,
    ...(body.before_cursor ? { before_cursor: body.before_cursor } : {}),
    ...(body.hasBefore !== undefined ? { has_before: body.hasBefore } : {}),
    notes: [...notes],
  };
}

// ---------------------------------------------------------------------------------------------
// Guarded chat post. The message text travels in the URL query string (that is the API's
// contract), so length is capped and text a web application firewall may block is flagged.

export const CHAT_POST_MAX_CHARS = 3000;

export function chatTextWarnings(text: string): string[] {
  const w: string[] = [];
  if (text.includes('<')) w.push('Contains "<". The text goes in the URL, and firewalls often block it; write "less than" or remove it.');
  if (/\b(select|union|insert|delete|drop|update|exec(ute)?)\b[\s\S]*\b(from|into|table|set|where)\b/i.test(text)) {
    w.push('Looks like SQL (e.g. "select … from"). Firewalls in front of the instance may block the request; rephrase it.');
  }
  if (/--|\/\*|\*\/|;\s*$|'\s*or\s+'?\d/i.test(text)) w.push('Contains SQL comment or injection-like characters (--, /*, quotes with OR); firewalls may block it.');
  return w;
}

export function confirmCode(host: string, chatId: number, text: string): string {
  return createHash('sha256').update(`${host}\n${chatId}\n${text}`).digest('hex').slice(0, 10);
}

export interface ChatPostPreview {
  status: 'preview';
  host: string;
  chat_id: number;
  trackor_id?: number;
  posts_as: string;
  text: string;
  characters: number;
  warnings: string[];
  confirm_code: string;
  next: string;
}

export async function prepareChatPost(
  client: OvClient,
  input: { host: string; trackorId?: number; chatId?: number; text: string; protectedHost: boolean },
): Promise<ChatPostPreview> {
  const text = input.text.trim();
  if (!text) throw new Error('The message text is empty.');
  if (text.length > CHAT_POST_MAX_CHARS) throw new Error(`The message is ${text.length} characters; the limit is ${CHAT_POST_MAX_CHARS}.`);
  const { chatId } = await resolveChatId(client, input.trackorId, input.chatId);
  const warnings = chatTextWarnings(text);
  if (input.protectedHost) warnings.push(`${input.host} is marked protected; this posts to it for real once confirmed.`);
  return {
    status: 'preview',
    host: input.host,
    chat_id: chatId,
    ...(input.trackorId !== undefined ? { trackor_id: input.trackorId } : {}),
    posts_as: "the API token's user",
    text,
    characters: text.length,
    warnings,
    confirm_code: confirmCode(input.host, chatId, text),
    next:
      'Nothing was posted. Show the user the exact text and target. Only after they approve it, call again with ' +
      'the same text and chat_id plus this confirm_code.',
  };
}

export interface ChatPostResult {
  status: 'posted';
  host: string;
  chat_id: number;
  chat_message_id: number | null;
  ts?: string;
  verified: boolean;
  detail: string;
}

export async function postChat(
  client: OvClient,
  input: { host: string; chatId: number; text: string; confirmCode: string },
): Promise<ChatPostResult> {
  const text = input.text.trim();
  if (text.length > CHAT_POST_MAX_CHARS) throw new Error(`The message is ${text.length} characters; the limit is ${CHAT_POST_MAX_CHARS}.`);
  const expected = confirmCode(input.host, input.chatId, text);
  if (input.confirmCode !== expected) {
    throw new Error('confirm_code does not match this host, chat and text. Run the preview again (no confirm_code) and get the user\'s approval for that exact text.');
  }
  let created: Record<string, unknown>;
  try {
    created = (await client.postQueryForm(`/api/v3/chats/${input.chatId}/messages`, [['text', text]])) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof OvHttpError && e.status === 403) {
      throw new Error(`${e.message}. A 403 here can also be a firewall blocking the text; see the preview warnings and rephrase.`);
    }
    throw e;
  }
  const id = typeof created?.chat_message_id === 'number' ? created.chat_message_id : null;
  // Read back: the newest messages should include the one just created.
  let verified = false;
  try {
    const back = (await client.getJson(`/api/v3/chats/${input.chatId}/messages`, [['per_page', '5']])) as { data?: Array<Record<string, unknown>> };
    verified = Array.isArray(back?.data) && back.data.some((m) => (id !== null ? m.chat_message_id === id : String(m.text ?? '') === text));
  } catch {
    verified = false;
  }
  return {
    status: 'posted',
    host: input.host,
    chat_id: input.chatId,
    chat_message_id: id,
    ...(typeof created?.ts === 'string' ? { ts: created.ts } : {}),
    verified,
    detail: verified ? 'Posted and read back.' : 'Posted, but the read-back did not find the message; check the chat.',
  };
}
