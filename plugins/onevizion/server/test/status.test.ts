import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResolvedConfig } from '../src/config.ts';
import { buildStatus } from '../src/status.ts';

const TOKEN = 'pubKey123:secretKey456';

function cfg(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    projectDir: '/nonexistent-project',
    url: 'https://dev.onevizion.com',
    host: 'dev.onevizion.com',
    urlSource: 'instance.json',
    protected: false,
    token: TOKEN,
    tokenSource: 'env',
    tokenEnvVar: 'OV_TOKEN_DEV_ONEVIZION_COM',
    warnings: [],
    ...overrides,
  };
}

function fakeFetch(status: number, body: string, seen?: { auth?: string; url?: string }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (seen) {
      seen.url = String(input);
      seen.auth = (init?.headers as Record<string, string>).Authorization;
    }
    return new Response(body, { status });
  }) as typeof fetch;
}

test('status never contains the token', async () => {
  const report = await buildStatus(cfg(), { checkAuth: false });
  const text = JSON.stringify(report);
  assert.ok(!text.includes('secretKey456'));
  assert.ok(!text.includes('pubKey123'));
  assert.equal(report.token.available, true);
  assert.equal(report.token.source, 'env');
});

test('auth check sends raw Bearer access:secret and counts types', async () => {
  const seen: { auth?: string; url?: string } = {};
  const report = await buildStatus(cfg(), {
    checkAuth: true,
    fetchImpl: fakeFetch(200, JSON.stringify([{ name: 'A' }, { name: 'B' }]), seen),
  });
  assert.equal(seen.auth, `Bearer ${TOKEN}`);
  assert.equal(seen.url, 'https://dev.onevizion.com/api/v3/schema/trackor_types');
  assert.deepEqual(report.auth_check, { ok: true, detail: 'GET /api/v3/schema/trackor_types returned 2 trackor types' });
});

test('401 is reported as a rejected token with a next step', async () => {
  const report = await buildStatus(cfg(), { checkAuth: true, fetchImpl: fakeFetch(401, 'nope') });
  assert.equal(report.auth_check?.ok, false);
  assert.match(report.auth_check!.detail, /401 \(token rejected\)/);
  assert.match(report.next_steps.join('\n'), /was rejected/);
});

test('network errors are redacted', async () => {
  const failing = (async () => {
    throw new Error(`connect failed for ${TOKEN}`);
  }) as typeof fetch;
  const report = await buildStatus(cfg(), { checkAuth: true, fetchImpl: failing });
  assert.equal(report.auth_check?.ok, false);
  assert.ok(!report.auth_check!.detail.includes('secretKey456'));
});

test('no instance gives a setup next step and skips auth', async () => {
  const report = await buildStatus(cfg({ url: null, host: null, token: null, tokenSource: 'none', urlSource: 'none' }), {
    checkAuth: true,
    fetchImpl: fakeFetch(500, ''),
  });
  assert.equal(report.auth_check, undefined);
  assert.match(report.next_steps[0], /instance\.json/);
});
