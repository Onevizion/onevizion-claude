import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startTokenPage } from '../src/token-page.ts';

const GOOD = 'goodAccess:goodSecret';

async function page(saved: string[] = []) {
  return startTokenPage({
    host: 'demo.onevizion.test',
    url: 'https://demo.onevizion.test',
    verify: async (t) => (t === GOOD ? { ok: true, trackorTypes: 7 } : { ok: false, reason: 'The instance rejected this token.' }),
    save: (t) => {
      saved.push(t);
      return '/home/x/.config/onevizion/hosts.json';
    },
    maxAttempts: 2,
  });
}

function post(pageUrl: string, body: unknown, headers: Record<string, string> = {}) {
  const origin = new URL(pageUrl).origin;
  return fetch(pageUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: JSON.stringify(body),
  });
}

type Reply = { ok: boolean; final?: boolean; message: string };
const reply = async (r: Promise<Response>) => (await (await r).json()) as Reply;

function rawGet(pageUrl: string, host: string): Promise<number> {
  const u = new URL(pageUrl);
  return new Promise((res, rej) => {
    request({ host: u.hostname, port: u.port, path: u.pathname, headers: { Host: host } }, (r) => {
      r.resume();
      res(r.statusCode ?? 0);
    })
      .on('error', rej)
      .end();
  });
}

test('serves the page only on its secret path, loopback host, with a strict CSP', async () => {
  const p = await page();
  assert.match(p.pageUrl, /^http:\/\/127\.0\.0\.1:\d+\/connect\/[0-9a-f]{48}$/);
  const res = await fetch(p.pageUrl);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /demo\.onevizion\.test/);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal((await fetch(new URL('/connect/wrong', p.pageUrl))).status, 404);
  assert.equal(await rawGet(p.pageUrl, 'evil.example:80'), 404);
  p.close();
});

test('refuses cross-origin and non-JSON posts', async () => {
  const p = await page();
  assert.equal((await post(p.pageUrl, { token: GOOD }, { Origin: 'https://evil.example' })).status, 403);
  const form = await fetch(p.pageUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: new URL(p.pageUrl).origin },
    body: `token=${GOOD}`,
  });
  assert.equal(form.status, 403);
  p.close();
});

test('rejects malformed and wrong tokens, then saves a good one and closes', async () => {
  const saved: string[] = [];
  const p = await page(saved);
  assert.match((await reply(post(p.pageUrl, { token: 'nocolon' }))).message, /access:secret/);
  const wrong = await reply(post(p.pageUrl, { token: 'bad:token' }));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.final, false);
  const ok = await reply(post(p.pageUrl, { token: GOOD }));
  assert.equal(ok.ok, true);
  assert.deepEqual(await p.outcome, { status: 'saved', trackorTypes: 7, storedIn: '/home/x/.config/onevizion/hosts.json' });
  assert.deepEqual(saved, [GOOD]);
  assert.equal((await fetch(p.pageUrl)).status, 404);
});

test('too many wrong tokens closes the page', async () => {
  const p = await page();
  await post(p.pageUrl, { token: 'bad:one' });
  const last = await reply(post(p.pageUrl, { token: 'bad:two' }));
  assert.equal(last.final, true);
  assert.deepEqual(await p.outcome, { status: 'closed' });
});

test('expires', async () => {
  const p = await startTokenPage({
    host: 'h',
    url: 'https://h',
    verify: async () => ({ ok: false, reason: 'x' }),
    save: () => '',
    ttlMs: 50,
  });
  assert.deepEqual(await p.outcome, { status: 'expired' });
});
