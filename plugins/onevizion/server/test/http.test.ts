// Error reporting in OvClient: the instance's own reason must reach the caller, without the token.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OvClient, OvHttpError } from '../src/http.ts';

const TOKEN = 'pubKey123:secretKey456';

function clientReturning(res: () => Response): OvClient {
  const fetchImpl = (async () => res()) as typeof fetch;
  return new OvClient({ url: 'https://dev.onevizion.com', token: TOKEN, fetchImpl });
}

async function errorOf(p: Promise<unknown>): Promise<OvHttpError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof OvHttpError);
    return e;
  }
  assert.fail('expected an OvHttpError');
}

test('a 500 with a plain-text body includes the reason', async () => {
  const c = clientReturning(() => new Response('Validation failed:\n  set the Owner field first.', { status: 500, headers: { 'content-type': 'text/plain;charset=UTF-8' } }));
  const e = await errorOf(c.postQueryForm('/api/v3/chats/7/messages', [['text', 'hi']]));
  assert.equal(e.status, 500);
  assert.equal(e.message, 'POST /api/v3/chats/7/messages -> HTTP 500: Validation failed: set the Owner field first.');
});

test('a 404 with a body shows the body instead of the generic hint', async () => {
  const c = clientReturning(() => new Response("Chat with id=[1] doesn't exists", { status: 404, headers: { 'content-type': 'text/plain' } }));
  const e = await errorOf(c.getJson('/api/v3/chats/1/messages'));
  assert.match(e.message, /HTTP 404: Chat with id=\[1\] doesn't exists$/);
  assert.doesNotMatch(e.message, /endpoint not available/);
});

test('an empty 404 keeps the generic hint', async () => {
  const c = clientReturning(() => new Response('', { status: 404 }));
  const e = await errorOf(c.getJson('/api/v3/nothing'));
  assert.equal(e.message, 'GET /api/v3/nothing -> HTTP 404 (endpoint not available on this instance)');
});

test('an HTML error page is not echoed', async () => {
  const c = clientReturning(() => new Response('<html><body><h1>403 Forbidden</h1></body></html>', { status: 403, headers: { 'content-type': 'text/html' } }));
  const e = await errorOf(c.postQueryForm('/api/v3/chats/7/messages', [['text', 'hi']]));
  assert.equal(e.message, 'POST /api/v3/chats/7/messages -> HTTP 403 (this token lacks permission)');
});

test('a JSON error body yields its message field', async () => {
  const c = clientReturning(() => new Response(JSON.stringify({ error_code: 'X1', message: 'Field is read-only' }), { status: 400, headers: { 'content-type': 'application/json' } }));
  const e = await errorOf(c.getJson('/api/v3/x'));
  assert.equal(e.message, 'GET /api/v3/x -> HTTP 400: Field is read-only');
});

test('a body that echoes the token is redacted', async () => {
  const c = clientReturning(() => new Response(`Bad credentials ${TOKEN}`, { status: 401, headers: { 'content-type': 'text/plain' } }));
  const e = await errorOf(c.getJson('/api/v3/x'));
  assert.match(e.message, /HTTP 401 \(token rejected\): Bad credentials/);
  assert.doesNotMatch(e.message, /pubKey123|secretKey456/);
});

test('a long body is truncated', async () => {
  const c = clientReturning(() => new Response('x'.repeat(2000), { status: 500, headers: { 'content-type': 'text/plain' } }));
  const e = await errorOf(c.getJson('/api/v3/x'));
  assert.ok(e.message.length < 600);
  assert.ok(e.message.endsWith('…'));
});
