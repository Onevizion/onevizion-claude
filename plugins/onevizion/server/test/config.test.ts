import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hostEnvVar, redact, resolveConfig, type ConfigInputs } from '../src/config.ts';

const TOKEN = 'pubKey123:secretKey456';
const OTHER = 'otherPub:otherSecret';

function sandbox(opts: { instance?: object | string; hosts?: object; env?: Record<string, string> } = {}): ConfigInputs {
  const root = mkdtempSync(join(tmpdir(), 'ov-config-'));
  const projectDir = join(root, 'project');
  const homeDir = join(root, 'home');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  if (opts.instance !== undefined) {
    mkdirSync(join(projectDir, '.onevizion'));
    const body = typeof opts.instance === 'string' ? opts.instance : JSON.stringify(opts.instance);
    writeFileSync(join(projectDir, '.onevizion', 'instance.json'), body);
  }
  if (opts.hosts !== undefined) {
    mkdirSync(join(homeDir, '.config', 'onevizion'), { recursive: true });
    const p = join(homeDir, '.config', 'onevizion', 'hosts.json');
    writeFileSync(p, JSON.stringify(opts.hosts));
    chmodSync(p, 0o600);
  }
  return { env: { ...(opts.env ?? {}) }, projectDir, homeDir };
}

test('nothing configured', () => {
  const cfg = resolveConfig(sandbox());
  assert.equal(cfg.url, null);
  assert.equal(cfg.urlSource, 'none');
  assert.equal(cfg.tokenSource, 'none');
});

test('instance.json is normalized and wins over default_url', () => {
  const cfg = resolveConfig(
    sandbox({
      instance: { url: 'https://Dev.OneVizion.com/some/path/' },
      env: { OV_DEFAULT_URL: 'https://prod.onevizion.com' },
    }),
  );
  assert.equal(cfg.url, 'https://dev.onevizion.com');
  assert.equal(cfg.host, 'dev.onevizion.com');
  assert.equal(cfg.urlSource, 'instance.json');
});

test('default_url used when there is no instance.json', () => {
  const cfg = resolveConfig(sandbox({ env: { OV_DEFAULT_URL: 'https://prod.onevizion.com/', OV_DEFAULT_TOKEN: TOKEN } }));
  assert.equal(cfg.url, 'https://prod.onevizion.com');
  assert.equal(cfg.urlSource, 'userConfig default_url');
  assert.equal(cfg.token, TOKEN);
  assert.equal(cfg.tokenSource, 'userConfig api_token');
});

test('unexpanded userConfig placeholders count as unset', () => {
  const cfg = resolveConfig(
    sandbox({ env: { OV_DEFAULT_URL: '${user_config.default_url}', OV_DEFAULT_TOKEN: '${user_config.api_token}' } }),
  );
  assert.equal(cfg.url, null);
  assert.deepEqual(cfg.warnings, []);
});

test('token precedence: env > hosts.json > userConfig', () => {
  const host = 'dev.onevizion.com';
  const base = {
    instance: { url: `https://${host}` },
    hosts: { hosts: { [host]: { token: OTHER } } },
  };
  const all = resolveConfig(
    sandbox({ ...base, env: { [hostEnvVar(host)]: TOKEN, OV_DEFAULT_URL: `https://${host}`, OV_DEFAULT_TOKEN: 'x:y' } }),
  );
  assert.equal(all.tokenSource, 'env');
  assert.equal(all.token, TOKEN);

  const noEnv = resolveConfig(sandbox({ ...base, env: { OV_DEFAULT_URL: `https://${host}`, OV_DEFAULT_TOKEN: 'x:y' } }));
  assert.equal(noEnv.tokenSource, 'hosts.json');
  assert.equal(noEnv.token, OTHER);
});

test('default token is never sent to a different host', () => {
  const cfg = resolveConfig(
    sandbox({
      instance: { url: 'https://dev.onevizion.com' },
      env: { OV_DEFAULT_URL: 'https://prod.onevizion.com', OV_DEFAULT_TOKEN: TOKEN },
    }),
  );
  assert.equal(cfg.host, 'dev.onevizion.com');
  assert.equal(cfg.token, null);
  assert.equal(cfg.tokenSource, 'none');
});

test('env var name is derived from the host', () => {
  assert.equal(hostEnvVar('oneteam.onevizion.com'), 'OV_TOKEN_ONETEAM_ONEVIZION_COM');
  assert.equal(hostEnvVar('localhost:8443'), 'OV_TOKEN_LOCALHOST_8443');
});

test('token in instance.json is ignored with a warning', () => {
  const cfg = resolveConfig(sandbox({ instance: { url: 'https://dev.onevizion.com', token: TOKEN } }));
  assert.equal(cfg.token, null);
  assert.match(cfg.warnings.join('\n'), /contains a "token" key/);
});

test('malformed instance.json is reported, not thrown', () => {
  const cfg = resolveConfig(sandbox({ instance: '{not json' }));
  assert.equal(cfg.url, null);
  assert.match(cfg.warnings.join('\n'), /instance\.json is invalid/);
});

test('protected flag is carried through', () => {
  const cfg = resolveConfig(sandbox({ instance: { url: 'https://prod.onevizion.com', protected: true } }));
  assert.equal(cfg.protected, true);
});

test('redact removes the token and both halves', () => {
  const text = `Bearer ${TOKEN} / pubKey123 / secretKey456 / fine`;
  assert.equal(redact(text, TOKEN), 'Bearer [REDACTED] / [REDACTED] / [REDACTED] / fine');
  assert.equal(redact(text, null), text);
});
