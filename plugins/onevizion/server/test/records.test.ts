// Synthetic fixtures only. Never copy real tenant data into tests.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OvClient } from '../src/http.ts';
import {
  chatTextWarnings,
  confirmCode,
  htmlToText,
  postChat,
  prepareChatPost,
  prepareUpdate,
  readChat,
  readTrackors,
  spillIfLarge,
  updateTrackors,
  valueMatches,
} from '../src/records.ts';

const TOKEN = 'pubKey123:secretKey456';
const HOST = 'dev.onevizion.com';

interface Seen {
  method: string;
  url: URL;
  body: unknown;
}

/** Routes requests by "METHOD pathname" to canned responses and records what was sent. */
function fakeClient(routes: Record<string, (u: URL) => Response>, seen: Seen[] = []): OvClient {
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    seen.push({ method, url, body: init?.body });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return new Response('not found', { status: 404 });
    return handler(url);
  }) as typeof fetch;
  return new OvClient({ url: `https://${HOST}`, token: TOKEN, fetchImpl });
}

const json = (v: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json', ...headers } });

test('htmlToText keeps line structure and decodes entities', () => {
  const html = '<div><b>Jane</b> &amp; Bob</div><p>line&nbsp;two<br>three</p><ul><li>a</li><li>b</li></ul>&#39;q&#x27;';
  assert.equal(htmlToText(html), "Jane & Bob\n\nline two\nthree\n\n- a\n- b\n'q'");
  assert.equal(htmlToText('one\r\ntwo &amp; three'), 'one\ntwo & three');
  assert.equal(htmlToText('one<br>\r\ntwo\r<br/>three<br>\n<br>four'), 'one\ntwo\nthree\n\nfour');
});

test('readTrackors builds the query, converts HTML and reports more pages', async () => {
  const seen: Seen[] = [];
  const client = fakeClient(
    {
      'GET /api/v3/trackor_types/Widget/trackors': () =>
        json([{ TRACKOR_ID: 1, TRACKOR_KEY: 'W-1', W_NOTES: '<p>hello<br>world</p>', W_COUNT: 3 }], { 'X-Total-Count': '40' }),
    },
    seen,
  );
  const out = await readTrackors(client, {
    trackorType: 'Widget',
    fields: ['W_NOTES', 'W_COUNT'],
    filters: { W_STATUS: 'Open' },
    sort: ['W_COUNT:desc'],
    perPage: 10,
  });
  const q = seen[0].url.searchParams;
  assert.equal(q.get('fields'), 'W_NOTES,W_COUNT');
  assert.equal(q.get('W_STATUS'), 'Open');
  assert.equal(q.get('sort'), 'W_COUNT:desc');
  assert.equal(q.get('page'), '1');
  assert.equal(q.get('per_page'), '10');
  assert.equal(out.records[0].W_NOTES, 'hello\nworld');
  assert.equal(out.records[0].W_COUNT, 3);
  assert.equal(out.total_count, 40);
  assert.match(out.notes.join('\n'), /page 2/);
});

test('readTrackors refuses unbounded reads, bad names and TRACKOR_ID in fields', async () => {
  const client = fakeClient({});
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['A'] }), /at least one filter/);
  await assert.rejects(readTrackors(client, { trackorType: 'Wid/get', fields: ['A'], filters: { B: '1' } }), /Invalid trackor type/);
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['A&x=1'], filters: { B: '1' } }), /Invalid field/);
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['TRACKOR_ID'], filters: { B: '1' } }), /TRACKOR_ID/);
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['A'], filters: { B: '1' }, sort: ['A:sideways'] }), /Invalid sort/);
});

test('readTrackors truncates long values with a note', async () => {
  const client = fakeClient({ 'GET /api/v3/trackor_types/Widget/trackors': () => json([{ TRACKOR_ID: 1, A: 'x'.repeat(500) }]) });
  const out = await readTrackors(client, { trackorType: 'Widget', fields: ['A'], filters: { TRACKOR_KEY: 'W-1' }, maxCharsPerField: 100 });
  assert.match(String(out.records[0].A), /^x{100}…\[truncated, 500 chars total\]$/);
  assert.match(out.notes[0], /A truncated/);
});

test('spillIfLarge writes big results to the cache and leaves small ones inline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ov-spill-'));
  try {
    assert.equal(spillIfLarge(dir, 'small', '{}'), null);
    const big = JSON.stringify({ v: 'y'.repeat(70_000) });
    const path = spillIfLarge(dir, 'Widget-p1', big);
    assert.ok(path && path.startsWith(join(dir, 'reads')));
    assert.equal(readFileSync(path!, 'utf8'), big);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readChat resolves the chat from the trackor and returns plain-text messages', async () => {
  const seen: Seen[] = [];
  const client = fakeClient(
    {
      'GET /api/v3/chats': () => json([{ chat_id: 77, trackor_id: 5 }]),
      'GET /api/v3/chats/77/messages': () =>
        json({ data: [{ chat_message_id: 9, ts: '2026-01-01T00:00:00', user_name: 'Test User', text: '<p>hi</p>' }], total_count: 1, hasBefore: false }),
    },
    seen,
  );
  const out = await readChat(client, { trackorId: 5, perPage: 2 });
  assert.equal(seen[0].url.searchParams.get('trackor_id'), '5');
  assert.equal(seen[1].url.searchParams.get('per_page'), '2');
  assert.equal(out.chat_id, 77);
  assert.deepEqual(out.messages, [{ chat_message_id: 9, ts: '2026-01-01T00:00:00', user_name: 'Test User', text: 'hi' }]);
});

test('readChat asks for chat_id when a trackor has several chats', async () => {
  const client = fakeClient({ 'GET /api/v3/chats': () => json([{ chat_id: 1, name: 'A' }, { chat_id: 2, name: 'B' }]) });
  await assert.rejects(readChat(client, { trackorId: 5 }), /has 2 chats: 1 \(A\), 2 \(B\)/);
});

test('chat post preview posts nothing and returns a code bound to host, chat and text', async () => {
  const seen: Seen[] = [];
  const client = fakeClient({ 'GET /api/v3/chats': () => json([{ chat_id: 77 }]) }, seen);
  const p = await prepareChatPost(client, { host: HOST, trackorId: 5, text: '  Looked at the logs, fix is deployed.  ', protectedHost: false });
  assert.equal(p.status, 'preview');
  assert.equal(p.chat_id, 77);
  assert.equal(p.text, 'Looked at the logs, fix is deployed.');
  assert.equal(p.confirm_code, confirmCode(HOST, 77, p.text));
  assert.deepEqual(p.warnings, []);
  assert.ok(seen.every((s) => s.method === 'GET'));
});

test('chat post preview flags firewall-unfriendly text and protected hosts', async () => {
  const client = fakeClient({});
  const p = await prepareChatPost(client, { host: HOST, chatId: 77, text: 'select name from users where a < b', protectedHost: true });
  assert.equal(p.warnings.length, 3);
  assert.deepEqual(chatTextWarnings('Customer will update us tomorrow'), []);
  await assert.rejects(prepareChatPost(client, { host: HOST, chatId: 77, text: 'x'.repeat(3001), protectedHost: false }), /limit is 3000/);
  await assert.rejects(prepareChatPost(client, { host: HOST, chatId: 77, text: '   ', protectedHost: false }), /empty/);
});

test('chat post refuses a wrong confirm_code without calling the API', async () => {
  const seen: Seen[] = [];
  const client = fakeClient({}, seen);
  await assert.rejects(postChat(client, { host: HOST, chatId: 77, text: 'hello', confirmCode: confirmCode(HOST, 77, 'hello!') }), /does not match/);
  assert.equal(seen.length, 0);
});

test('chat post sends text in the query with a multipart body and reads it back', async () => {
  const seen: Seen[] = [];
  const client = fakeClient(
    {
      'POST /api/v3/chats/77/messages': () => json({ chat_message_id: 501, ts: '2026-01-01T00:00:00', text: 'hello there' }),
      'GET /api/v3/chats/77/messages': () => json({ data: [{ chat_message_id: 501, text: 'hello there' }] }),
    },
    seen,
  );
  const out = await postChat(client, { host: HOST, chatId: 77, text: 'hello there', confirmCode: confirmCode(HOST, 77, 'hello there') });
  const post = seen.find((s) => s.method === 'POST')!;
  assert.equal(post.url.searchParams.get('text'), 'hello there');
  assert.ok(post.body instanceof FormData);
  assert.deepEqual({ id: out.chat_message_id, verified: out.verified }, { id: 501, verified: true });
});

test('readTrackors sends search conditions as a plain-text POST and refuses to mix them with filters', async () => {
  const seen: Seen[] = [];
  const client = fakeClient({ 'POST /api/v3/trackor_types/Widget/trackors/search': () => json([{ TRACKOR_ID: 1 }, { TRACKOR_ID: 2 }]) }, seen);
  const search = 'greater(W_START, "2026-01-05T07:00:00") and is_null(W_OWNER)';
  const out = await readTrackors(client, { trackorType: 'Widget', fields: ['TRACKOR_KEY'], search, perPage: 2 });
  assert.equal(seen[0].body, search);
  assert.equal(seen[0].url.searchParams.get('fields'), 'TRACKOR_KEY');
  assert.equal(out.returned, 2);
  assert.match(out.notes[0], /page is full/);
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['A'], search, filters: { B: '1' } }), /not both/);
  await assert.rejects(readTrackors(client, { trackorType: 'Widget', fields: ['A'], search: '  ' }), /at least one filter/);
});

test('valueMatches accepts the ways the instance formats values', () => {
  assert.ok(valueMatches('jdoe (Jane Doe)', 'jdoe'));
  assert.ok(!valueMatches('jdoe2 (Jane Doe)', 'jdoe'));
  assert.ok(valueMatches('1', true) && valueMatches('5', 5) && valueMatches(null, null) && valueMatches('a\r\nb', 'a\nb'));
  assert.ok(!valueMatches('*x', '*') && !valueMatches('', 'x') && !valueMatches('x', null));
});

/**
 * A small instance: setting W_GROUP makes a "rule" set W_STATE to Grouped, except on the ids in
 * brokenRule, where the rule fails silently and the PUT still answers 200.
 */
function widgets(ids: number[], brokenRule: number[] = []) {
  const db = new Map(ids.map((id) => [id, { TRACKOR_ID: id, TRACKOR_KEY: `W-${id}`, W_GROUP: null, W_STATE: null, W_KIND: null } as Record<string, unknown>]));
  const puts: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === 'PUT') {
      const id = Number(url.pathname.split('/').pop());
      puts.push(id);
      Object.assign(db.get(id)!, JSON.parse(String(init.body)));
      if (!brokenRule.includes(id)) db.get(id)!.W_STATE = 'Grouped';
      return new Response('', { status: 200 });
    }
    assert.equal(url.pathname, '/api/v3/trackor_types/Widget/trackors');
    const rec = db.get(Number(url.searchParams.get('TRACKOR_ID')));
    return json(rec ? [rec] : []);
  }) as typeof fetch;
  return { db, puts, client: new OvClient({ url: `https://${HOST}`, token: TOKEN, fetchImpl }) };
}
const change = (ids: number[]) => ({
  host: HOST,
  trackorType: 'Widget',
  trackorIds: ids,
  fields: { W_GROUP: 'G-1', W_KIND: 'Blue' },
  expectAfter: { W_STATE: 'Grouped' },
});

test('update preview writes nothing, groups current values and flags overwrites', async () => {
  const w = widgets([1, 2, 3]);
  w.db.get(3)!.W_KIND = 'Red';
  const p = await prepareUpdate(w.client, { ...change([3, 1, 2, 2]), protectedHost: true });
  assert.equal(p.records, 3);
  assert.deepEqual(p.current.map((g) => g.records), [['W-1 (1)', 'W-2 (2)'], ['W-3 (3)']]);
  assert.match(p.warnings[0], /W_KIND: replaces a different existing value on 1 of 3/);
  assert.match(p.warnings.at(-1)!, /protected/);
  assert.deepEqual(w.puts, []);
});

test('update writes every record and checks what the rules set', async () => {
  const w = widgets([1, 2]);
  const { confirm_code } = await prepareUpdate(w.client, { ...change([1, 2]), protectedHost: false });
  const out = await updateTrackors(w.client, { ...change([2, 1]), confirmCode: confirm_code });
  assert.equal(out.status, 'updated');
  assert.deepEqual(out.updated, ['W-1 (1)', 'W-2 (2)']);
  assert.deepEqual(out.after, [{ values: { W_GROUP: 'G-1', W_KIND: 'Blue', W_STATE: 'Grouped' }, count: 2 }]);
});

test('update stops when a rule silently fails, and says what was not attempted', async () => {
  const w = widgets([1, 2, 3], [2]);
  const { confirm_code } = await prepareUpdate(w.client, { ...change([1, 2, 3]), protectedHost: false });
  const out = await updateTrackors(w.client, { ...change([1, 2, 3]), confirmCode: confirm_code });
  assert.equal(out.status, 'stopped');
  assert.equal(out.failed?.record, 'W-2 (2)');
  assert.match(out.failed!.reason, /W_STATE/);
  assert.deepEqual(out.not_attempted, ['W-3 (3)']);
  assert.deepEqual(w.puts, [1, 2]);
});

test('update refuses changed arguments, records changed since the preview, and missing records', async () => {
  const w = widgets([1, 2]);
  const { confirm_code } = await prepareUpdate(w.client, { ...change([1]), protectedHost: false });
  await assert.rejects(updateTrackors(w.client, { ...change([1, 2]), confirmCode: confirm_code }), /does not match/);
  await assert.rejects(updateTrackors(w.client, { ...change([1]), fields: { W_GROUP: 'G-2' }, confirmCode: confirm_code }), /does not match/);
  w.db.get(1)!.W_GROUP = 'G-9';
  await assert.rejects(updateTrackors(w.client, { ...change([1]), confirmCode: confirm_code }), /record changed since then/);
  await assert.rejects(prepareUpdate(w.client, { ...change([7]), protectedHost: false }), /No Widget record with TRACKOR_ID 7/);
  await assert.rejects(prepareUpdate(w.client, { ...change([1]), fields: { 'Parent.X': '1' }, protectedHost: false }), /parent field/);
  assert.deepEqual(w.puts, []);
});

test('update accepts "*" for a value the instance generates', async () => {
  const w = widgets([1], [1]);
  const c = { ...change([1]), expectAfter: { W_STATE: '*' } };
  const { confirm_code } = await prepareUpdate(w.client, { ...c, protectedHost: false });
  const out = await updateTrackors(w.client, { ...c, confirmCode: confirm_code });
  assert.equal(out.status, 'stopped');
});
