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
  readChat,
  readTrackors,
  spillIfLarge,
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
