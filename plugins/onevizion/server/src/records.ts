// Generic record and chat access for any OneVizion instance:
//   readTrackors      GET  /api/v3/trackor_types/{type}/trackors, or POST …/trackors/search
//   prepare/updateTrackors  PUT /api/v3/trackors/{id}    (guarded: preview -> confirm_code -> put)
//   prepare/createTrackor   POST /api/v3/trackor_types/{type}/trackors (guarded: preview -> one-time confirm_code -> post)
//   readChat          GET  /api/v3/chats?trackor_id=…  +  GET /api/v3/chats/{id}/messages
//   prepare/postChat  POST /api/v3/chats/{id}/messages   (guarded: preview -> confirm_code -> post)
//
// Nothing here knows about any particular tenant's trackor types or fields.

import { createHash, randomBytes } from 'node:crypto';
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
  /** Search conditions, e.g. `greater(START, "2026-01-05T07:00:00") and is_null(OWNER)`. Not combinable with the filters. */
  search?: string;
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
  const search = input.search?.trim();
  if (search && (Object.keys(filters).length || input.savedFilter)) {
    throw new Error('Use either search or filters/saved_filter, not both: the search endpoint ignores filters. Put every condition in search.');
  }
  if (!search && !Object.keys(filters).length && !input.savedFilter) {
    throw new Error('Give at least one filter (e.g. {"TRACKOR_KEY": "123"}), a saved_filter or a search condition, so the read is bounded.');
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

  const endpoint = `/api/v3/trackor_types/${encodeURIComponent(input.trackorType)}/trackors`;
  const { body, headers } = search
    ? await client.postTextWithHeaders(`${endpoint}/search`, search, query)
    : await client.getJsonWithHeaders(endpoint, query);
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
  else if (total === null && records.length === perPage) notes.add(`The page is full, so more records may exist. Ask for page ${page + 1}.`);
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
// Guarded field update: the same field values on one or more records of one type. Rules on the
// instance can fire on each write and can swallow their own errors, so HTTP 200 proves little.
// Every record is read back, and the run stops at the first one that did not end up as expected.

export type FieldValue = string | number | boolean | null;

export const UPDATE_MAX_RECORDS = 200;
/** In expectAfter: any non-empty value will do (for values the instance generates). */
export const ANY_VALUE = '*';

export interface UpdateTrackorsInput {
  host: string;
  trackorType: string;
  trackorIds: number[];
  fields: Record<string, FieldValue>;
  /** Other fields the instance should set by itself, with the value expected after the write. */
  expectAfter?: Record<string, string>;
}

type Row = { trackor_id: number; trackor_key: string | null; values: Record<string, unknown> };

/** Validates the names and returns every field to read back: the ones written plus expect_after. */
function checkFieldNames(fields: Record<string, FieldValue>, expectAfter: Record<string, string> = {}): string[] {
  const names = Object.keys(fields);
  if (!names.length) throw new Error('Give at least one field to set.');
  for (const n of names) {
    assertName('field', n);
    if (n.includes('.')) throw new Error(`Cannot set parent field ${n}; update the parent record instead.`);
    if (n.toUpperCase() === 'TRACKOR_ID') throw new Error('TRACKOR_ID cannot be set or changed.');
  }
  const expected = Object.keys(expectAfter);
  for (const n of expected) {
    assertName('expect_after field', n);
    if (n in fields) throw new Error(`${n} is in both fields and expect_after; fields are always checked after the write.`);
  }
  return [...names, ...expected];
}

/** Fields that did not end up with the written value, or with the one a rule was expected to set. */
function mismatchedFields(values: Record<string, unknown>, fields: Record<string, FieldValue>, expectAfter: Record<string, string> = {}): string[] {
  return [
    ...Object.keys(fields).filter((f) => !valueMatches(values[f], fields[f])),
    ...Object.keys(expectAfter).filter((f) =>
      expectAfter[f] === ANY_VALUE ? valueMatches(values[f], null) : !valueMatches(values[f], expectAfter[f]),
    ),
  ];
}

function checkUpdateInput(input: UpdateTrackorsInput): { ids: number[]; readFields: string[] } {
  assertName('trackor type', input.trackorType);
  const readFields = checkFieldNames(input.fields, input.expectAfter);
  const ids = [...new Set(input.trackorIds)].sort((a, b) => a - b);
  if (!ids.length) throw new Error('Give at least one trackor_id.');
  if (ids.length > UPDATE_MAX_RECORDS) throw new Error(`${ids.length} records; the limit is ${UPDATE_MAX_RECORDS} per call.`);
  return { ids, readFields };
}

/** Reads through the type endpoint, so an id that belongs to another trackor type is not found. */
async function readRow(client: OvClient, type: string, id: number, fields: string[]): Promise<Row> {
  const wanted = [...new Set(['TRACKOR_KEY', ...fields])];
  const body = await client.getJson(`/api/v3/trackor_types/${encodeURIComponent(type)}/trackors`, [
    ['fields', wanted.join(',')],
    ['TRACKOR_ID', String(id)],
  ]);
  const rec = Array.isArray(body) && body.length === 1 ? (body[0] as Record<string, unknown>) : null;
  if (!rec || Number(rec.TRACKOR_ID) !== id) throw new Error(`No ${type} record with TRACKOR_ID ${id} (or the token's user can't see it).`);
  const values: Record<string, unknown> = {};
  for (const f of fields) values[f] = rec[f] ?? null;
  return { trackor_id: id, trackor_key: typeof rec.TRACKOR_KEY === 'string' ? rec.TRACKOR_KEY : null, values };
}

async function readRows(client: OvClient, type: string, ids: number[], fields: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += 8) {
    rows.push(...(await Promise.all(ids.slice(i, i + 8).map((id) => readRow(client, type, id, fields)))));
  }
  return rows;
}

/**
 * Compares a value read back with the one written. Numbers and checkboxes come back as strings, and
 * selectors as display text such as "jdoe (Jane Doe)" for the key "jdoe".
 */
export function valueMatches(actual: unknown, wanted: FieldValue): boolean {
  const empty = actual === null || actual === undefined || actual === '';
  if (wanted === null || wanted === '') return empty;
  if (empty) return false;
  const a = String(actual).replace(/\r\n?/g, '\n').trim();
  const w = (typeof wanted === 'boolean' ? (wanted ? '1' : '0') : String(wanted)).replace(/\r\n?/g, '\n').trim();
  return a === w || (a.startsWith(`${w} (`) && a.endsWith(')')) || (looksLikeHtml(a) && htmlToText(a) === w);
}

/** Bound to the current values too, so a record that changed after the preview is not overwritten. */
function updateCode(input: UpdateTrackorsInput, rows: Row[]): string {
  const sorted = (o: Record<string, unknown>) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
  const payload = [input.host, input.trackorType, sorted(input.fields), sorted(input.expectAfter ?? {}), rows.map((r) => [r.trackor_id, sorted(r.values)])];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 10);
}

export interface UpdatePreview {
  status: 'preview';
  host: string;
  trackor_type: string;
  records: number;
  set: Record<string, FieldValue>;
  expect_after?: Record<string, string>;
  /** Records grouped by their current values, so overwrites stand out. */
  current: Array<{ values: Record<string, unknown>; count: number; records: string[] }>;
  warnings: string[];
  confirm_code: string;
  next: string;
}

const label = (r: Row) => (r.trackor_key ? `${r.trackor_key} (${r.trackor_id})` : String(r.trackor_id));

export async function prepareUpdate(client: OvClient, input: UpdateTrackorsInput & { protectedHost: boolean }): Promise<UpdatePreview> {
  const { ids, readFields } = checkUpdateInput(input);
  const rows = await readRows(client, input.trackorType, ids, readFields);
  const groups = new Map<string, { values: Record<string, unknown>; count: number; records: string[] }>();
  for (const r of rows) {
    const k = JSON.stringify(r.values);
    const g = groups.get(k) ?? { values: r.values, count: 0, records: [] };
    g.count += 1;
    g.records.push(label(r));
    groups.set(k, g);
  }
  const warnings: string[] = [];
  for (const [f, v] of Object.entries(input.fields)) {
    const n = rows.filter((r) => !valueMatches(r.values[f], null) && !valueMatches(r.values[f], v)).length;
    if (n) warnings.push(`${f}: replaces a different existing value on ${n} of ${rows.length} records.`);
  }
  warnings.push('Rules and automations on the instance may fire for each record (notifications, locks, new records).');
  if (input.protectedHost) warnings.push(`${input.host} is marked protected; this changes its data for real once confirmed.`);
  return {
    status: 'preview',
    host: input.host,
    trackor_type: input.trackorType,
    records: rows.length,
    set: input.fields,
    ...(input.expectAfter ? { expect_after: input.expectAfter } : {}),
    current: [...groups.values()],
    warnings,
    confirm_code: updateCode(input, rows),
    next:
      'Nothing was changed. Show the user the records, the current values and the new values. Only after they approve, ' +
      'call again with the same arguments plus this confirm_code.',
  };
}

export interface UpdateResult {
  status: 'updated' | 'stopped';
  host: string;
  trackor_type: string;
  updated: string[];
  /** Values read back, grouped like the preview. */
  after: Array<{ values: Record<string, unknown>; count: number }>;
  failed?: { record: string; reason: string; values?: Record<string, unknown> };
  not_attempted: string[];
  detail: string;
}

export async function updateTrackors(client: OvClient, input: UpdateTrackorsInput & { confirmCode: string }): Promise<UpdateResult> {
  const { ids, readFields } = checkUpdateInput(input);
  const rows = await readRows(client, input.trackorType, ids, readFields);
  if (updateCode(input, rows) !== input.confirmCode) {
    throw new Error('confirm_code does not match: the arguments differ from the preview, or a record changed since then. Nothing was changed. Run the preview again and get approval for it.');
  }
  const updated: string[] = [];
  const after = new Map<string, { values: Record<string, unknown>; count: number }>();
  let failed: UpdateResult['failed'];
  let i = 0;
  // One at a time: rules can depend on the previous write, and a failure must stop the rest.
  for (; i < rows.length && !failed; i += 1) {
    const row = rows[i];
    let writeError: string | null = null;
    try {
      await client.putJson(`/api/v3/trackors/${row.trackor_id}`, input.fields);
    } catch (e) {
      writeError = (e as Error).message;
    }
    let values: Record<string, unknown> | undefined;
    let readError: string | null = null;
    try {
      values = (await readRow(client, input.trackorType, row.trackor_id, readFields)).values;
    } catch (e) {
      readError = (e as Error).message;
    }
    const off = values ? mismatchedFields(values, input.fields, input.expectAfter) : [];
    if (writeError || readError || off.length) {
      const reason = [
        writeError && `Write failed: ${writeError}`,
        readError && `Read-back failed, so its state is unknown: ${readError}`,
        off.length ? `Not as expected after the write: ${off.join(', ')}` : null,
      ].filter(Boolean);
      failed = { record: label(row), reason: reason.join(' | '), ...(values ? { values } : {}) };
    } else {
      updated.push(label(row));
      const k = JSON.stringify(values);
      const g = after.get(k) ?? { values: values!, count: 0 };
      g.count += 1;
      after.set(k, g);
    }
  }
  return {
    status: failed ? 'stopped' : 'updated',
    host: input.host,
    trackor_type: input.trackorType,
    updated,
    after: [...after.values()],
    ...(failed ? { failed } : {}),
    not_attempted: rows.slice(i).map(label),
    detail: failed
      ? 'Stopped at the first record that did not end up as expected. Records in updated stay changed. Tell the user before doing anything else.'
      : `Updated and read back ${updated.length} record(s).`,
  };
}

// ---------------------------------------------------------------------------------------------
// Create

export interface ParentRef {
  trackorType: string;
  /** Exact TRACKOR_KEY of the parent record. */
  key: string;
}

export interface CreateTrackorInput {
  host: string;
  trackorType: string;
  fields: Record<string, FieldValue>;
  parents?: ParentRef[];
  expectAfter?: Record<string, string>;
  /** Search conditions that would find a record like this one, on the same trackor type. */
  duplicateSearch?: string;
}

interface ResolvedParent {
  trackor_type: string;
  trackor_id: number;
  trackor_key: string;
  /** What the create call sends as the TRACKOR_KEY filter. */
  filterValue: string;
}

interface FoundRecord {
  trackor_id: number;
  trackor_key: string | null;
}

const DUPLICATE_SEARCH_LIMIT = 50;
const CREATE_ECHO_MAX_CHARS = 1000;

const typeEndpoint = (type: string) => `/api/v3/trackor_types/${encodeURIComponent(type)}/trackors`;

function checkCreateInput(input: CreateTrackorInput): string[] {
  assertName('trackor type', input.trackorType);
  const seen = new Set<string>();
  for (const p of input.parents ?? []) {
    assertName('parent trackor type', p.trackorType);
    if (p.trackorType.includes('.')) throw new Error(`Invalid parent trackor type: ${p.trackorType}`);
    if (!p.key.trim() || /["*]/.test(p.key)) throw new Error(`Give the exact TRACKOR_KEY of the ${p.trackorType} parent, without quotes or wildcards.`);
    if (seen.has(p.trackorType)) throw new Error(`Give only one ${p.trackorType} parent.`);
    seen.add(p.trackorType);
  }
  return checkFieldNames(input.fields, input.expectAfter);
}

async function keysMatching(client: OvClient, type: string, filterValue: string): Promise<FoundRecord[]> {
  const body = await client.getJson(typeEndpoint(type), [
    ['fields', 'TRACKOR_KEY'],
    ['TRACKOR_KEY', filterValue],
    ['page', '1'],
    ['per_page', '2'],
  ]);
  if (!Array.isArray(body)) throw new Error('Unexpected response: expected a JSON array of trackors.');
  return body.map(toFound);
}

const toFound = (r: unknown): FoundRecord => {
  const rec = r as Record<string, unknown>;
  return { trackor_id: Number(rec.TRACKOR_ID), trackor_key: typeof rec.TRACKOR_KEY === 'string' ? rec.TRACKOR_KEY : null };
};

/**
 * A plain filter value also matches keys that merely contain it, so "Acme" can find "Acme West" and
 * file the record under the wrong parent. Double quotes ask for an exact match. The plain value is
 * sent only when it finds that one record; otherwise the quoted one, which can miss but not mis-match.
 */
async function resolveParent(client: OvClient, p: ParentRef): Promise<ResolvedParent> {
  const quoted = `"${p.key}"`;
  const [exact, plain] = await Promise.all([keysMatching(client, p.trackorType, quoted), keysMatching(client, p.trackorType, p.key)]);
  if (exact.length !== 1 || exact[0].trackor_key === null) {
    const near = plain.map((r) => r.trackor_key).join(', ');
    throw new Error(
      exact.length > 1
        ? `More than one ${p.trackorType} record has the key "${p.key}".`
        : `No ${p.trackorType} record has exactly the key "${p.key}" (or the token's user can't see it).${near ? ` Similar: ${near}.` : ''}`,
    );
  }
  const unique = plain.length === 1 && plain[0].trackor_id === exact[0].trackor_id;
  return { trackor_type: p.trackorType, trackor_id: exact[0].trackor_id, trackor_key: exact[0].trackor_key, filterValue: unique ? p.key : quoted };
}

async function findDuplicates(client: OvClient, input: CreateTrackorInput): Promise<FoundRecord[]> {
  const search = input.duplicateSearch?.trim();
  if (!search) return [];
  const { body } = await client.postTextWithHeaders(`${typeEndpoint(input.trackorType)}/search`, search, [
    ['fields', 'TRACKOR_KEY'],
    ['page', '1'],
    ['per_page', String(DUPLICATE_SEARCH_LIMIT)],
  ]);
  if (!Array.isArray(body)) throw new Error('Unexpected response: expected a JSON array of trackors.');
  return body.map(toFound).sort((a, b) => a.trackor_id - b.trackor_id);
}

function createDigest(input: CreateTrackorInput, parents: ResolvedParent[], duplicates: FoundRecord[]): string {
  const sorted = (o: Record<string, unknown>) => Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1));
  const payload = [
    input.host,
    input.trackorType,
    sorted(input.fields),
    sorted(input.expectAfter ?? {}),
    parents.map((p) => [p.trackor_type, p.trackor_id]).sort(),
    input.duplicateSearch?.trim() ?? '',
    duplicates.map((d) => d.trackor_id),
  ];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Codes from previews that have not been used, with what each one approves. Unlike an update, the same
 * create can run twice, so a code is random, works once, and is gone after a restart of the server.
 */
const pendingCreates = new Map<string, string>();

export interface CreatePreview {
  status: 'preview';
  host: string;
  trackor_type: string;
  fields: Record<string, FieldValue>;
  parents: Array<{ trackor_type: string; trackor_id: number; trackor_key: string }>;
  expect_after?: Record<string, string>;
  /** Records the duplicate search finds now; absent when no search was given. */
  possible_duplicates?: FoundRecord[];
  warnings: string[];
  confirm_code: string;
  next: string;
}

const publicParent = ({ trackor_type, trackor_id, trackor_key }: ResolvedParent) => ({ trackor_type, trackor_id, trackor_key });
const parentKeyField = (p: { trackor_type: string }) => `${p.trackor_type}.TRACKOR_KEY`;

export async function prepareCreate(client: OvClient, input: CreateTrackorInput & { protectedHost: boolean }): Promise<CreatePreview> {
  const readFields = checkCreateInput(input);
  const parents = await Promise.all((input.parents ?? []).map((p) => resolveParent(client, p)));
  // Matches nothing, but the instance still rejects unknown or unreadable fields and wrong parent types.
  await client.getJson(typeEndpoint(input.trackorType), [
    ['fields', [...new Set(['TRACKOR_KEY', ...readFields, ...parents.map(parentKeyField)])].join(',')],
    ['TRACKOR_KEY', '"no-such-key-ov-preview"'],
    ['page', '1'],
    ['per_page', '1'],
  ]);
  const duplicates = await findDuplicates(client, input);

  const warnings: string[] = [];
  if (duplicates.length) {
    const more = duplicates.length === DUPLICATE_SEARCH_LIMIT ? ` (the first ${DUPLICATE_SEARCH_LIMIT})` : '';
    warnings.push(`duplicate_search already finds ${duplicates.length} record(s)${more}. Check them with the user before creating another.`);
  }
  if (!input.duplicateSearch?.trim()) warnings.push('No duplicate_search given, so nothing was checked for an existing record.');
  if (!parents.length) warnings.push('No parents given: the record will not be linked to any parent record.');
  warnings.push('Rules and automations on the instance may fire (notifications, locks, new records). This tool cannot delete a record.');
  if (input.protectedHost) warnings.push(`${input.host} is marked protected; this creates a real record once confirmed.`);

  const code = randomBytes(5).toString('hex');
  pendingCreates.set(code, createDigest(input, parents, duplicates));
  return {
    status: 'preview',
    host: input.host,
    trackor_type: input.trackorType,
    fields: input.fields,
    parents: parents.map(publicParent),
    ...(input.expectAfter ? { expect_after: input.expectAfter } : {}),
    ...(input.duplicateSearch?.trim() ? { possible_duplicates: duplicates } : {}),
    warnings,
    confirm_code: code,
    next:
      'Nothing was created. Show the user the fields, the parents and any possible duplicates. Only after they approve, ' +
      'call again with the same arguments plus this confirm_code. The code works once.',
  };
}

export interface CreateResult {
  /** created_with_differences: the record EXISTS but is not as requested. unknown: it may or may not exist. */
  status: 'created' | 'created_with_differences' | 'unknown';
  trackor_id: number | null;
  trackor_key: string | null;
  host: string;
  trackor_type: string;
  values?: Record<string, unknown>;
  differences?: string[];
  /** After an unclear answer: records the duplicate search finds that were not there before. */
  new_matches?: FoundRecord[];
  detail: string;
}

/** Statuses that say the instance refused the request. Anything else is an unclear answer. */
const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 408;

export async function createTrackor(client: OvClient, input: CreateTrackorInput & { confirmCode: string }): Promise<CreateResult> {
  const readFields = checkCreateInput(input);
  const approved = pendingCreates.get(input.confirmCode);
  if (approved === undefined) {
    throw new Error('confirm_code is unknown or was already used. Nothing was created by this call. If an earlier call used it, look for that record before running a new preview.');
  }
  const parents = await Promise.all((input.parents ?? []).map((p) => resolveParent(client, p)));
  const before = await findDuplicates(client, input);
  if (createDigest(input, parents, before) !== approved) {
    throw new Error('confirm_code does not match: the arguments differ from the preview, or a parent or the duplicate_search result changed since then. Nothing was created. Run the preview again and get approval for it.');
  }
  // Used up before the write, so neither a retry nor a parallel call can create a second record.
  if (!pendingCreates.delete(input.confirmCode)) throw new Error('confirm_code was already used. Nothing was created by this call.');

  const base = { host: input.host, trackor_type: input.trackorType };
  let created: FoundRecord;
  try {
    const answer = await client.postJsonForText(typeEndpoint(input.trackorType), {
      fields: input.fields,
      ...(parents.length ? { parents: parents.map((p) => ({ trackor_type: p.trackor_type, filter: { TRACKOR_KEY: p.filterValue } })) } : {}),
    });
    created = toFound(JSON.parse(answer));
    if (!Number.isSafeInteger(created.trackor_id) || created.trackor_id <= 0) throw new Error('the answer has no TRACKOR_ID');
  } catch (e) {
    const reason = (e as Error).message;
    const found = await lookForRecord(client, input, before, reason);
    // A refusal can still follow the insert (e.g. over a parent), so a new match overrules it.
    if (e instanceof OvHttpError && isRefusal(e.status) && !found.new_matches?.length) {
      const firewall = e.status === 403 ? ' A 403 without a reason can also be a web firewall blocking the text.' : '';
      throw new Error(`Nothing was created: ${reason.replace(/\.$/, "")}.${firewall} The confirm_code is used up; run the preview again after fixing it.`);
    }
    return { status: 'unknown', trackor_id: null, trackor_key: null, ...base, ...found };
  }

  const ids = { trackor_id: created.trackor_id, trackor_key: created.trackor_key };
  const exists = `${input.trackorType} ${created.trackor_key ?? ''} (${created.trackor_id}) now exists. Do not create it again.`;
  let row: Row;
  try {
    row = await readRow(client, input.trackorType, created.trackor_id, [...readFields, ...parents.map(parentKeyField)]);
  } catch (e) {
    return { status: 'created_with_differences', ...ids, ...base, differences: [`Could not read it back: ${(e as Error).message}`], detail: `${exists} Its values were not checked.` };
  }
  const differences = [
    ...mismatchedFields(row.values, input.fields, input.expectAfter).map((f) => `${f} is not as expected`),
    ...parents.filter((p) => row.values[parentKeyField(p)] !== p.trackor_key).map((p) => `Not linked to the ${p.trackor_type} parent ${p.trackor_key}`),
  ];
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row.values)) values[k] = shapeValue(v, 'text', CREATE_ECHO_MAX_CHARS, new Set(), k);
  return {
    status: differences.length ? 'created_with_differences' : 'created',
    ...ids,
    ...base,
    values,
    ...(differences.length ? { differences } : {}),
    detail: differences.length ? `${exists} It differs from the request, possibly because of a rule. Tell the user before changing it.` : `${exists} It was read back and matches.`,
  };
}

/** After an unclear answer, says which records appeared since the check just before the write. */
async function lookForRecord(client: OvClient, input: CreateTrackorInput, before: FoundRecord[], reason: string): Promise<Pick<CreateResult, 'new_matches' | 'detail'>> {
  const lead = `No clear answer (${reason}), so the record may or may not exist.`;
  const look = 'Look for it on the instance with the user before trying again.';
  if (!input.duplicateSearch?.trim()) return { detail: `${lead} ${look}` };
  try {
    const known = new Set(before.map((d) => d.trackor_id));
    const fresh = (await findDuplicates(client, input)).filter((d) => !known.has(d.trackor_id));
    return {
      new_matches: fresh,
      detail: fresh.length
        ? `${lead} duplicate_search now finds ${fresh.length} new record(s), so it was probably created. Read it; do not create it again.`
        : `${lead} duplicate_search finds nothing new yet, but the instance may still be working on it. ${look}`,
    };
  } catch (e) {
    return { detail: `${lead} The duplicate_search failed too (${(e as Error).message}). ${look}` };
  }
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
