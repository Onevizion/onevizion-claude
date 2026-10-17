// Stores a OneVizion API token for one host in ~/.config/onevizion/hosts.json (mode 600).
// Run it yourself in a terminal; the token is read with echo off and never goes through Claude.
//
//   node set-token.mjs <host-or-url>            prompt for the token
//   pbpaste | node set-token.mjs <host-or-url>  read it from stdin
//   node set-token.mjs <host-or-url> --remove   delete the stored token

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HOSTS_FILE, isTokenShaped, normalizeUrl } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';

function usage(): never {
  console.error('usage: node set-token.mjs <host-or-url> [--remove]');
  process.exit(2);
}

function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((res) => {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => (buf += c));
      stdin.on('end', () => res(buf.split(/\r?\n/)[0].trim()));
    });
  }
  process.stdout.write(prompt);
  return new Promise((res) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          res(value.trim());
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const target = args.find((a) => !a.startsWith('--'));
  if (!target) usage();
  const remove = args.includes('--remove');
  const { url, host } = normalizeUrl(target.includes('://') ? target : `https://${target}`);

  const path = join(homedir(), HOSTS_FILE);
  let data: { hosts: Record<string, { token?: string }> } = { hosts: {} };
  if (existsSync(path)) {
    data = JSON.parse(readFileSync(path, 'utf8'));
    data.hosts ??= {};
  }

  if (remove) {
    delete data.hosts[host];
  } else {
    const token = await readHidden(`API token for ${host} (access:secret, input hidden): `);
    if (!isTokenShaped(token)) {
      console.error('That does not look like an access:secret token. Nothing was saved.');
      process.exit(1);
    }
    process.stdout.write(`Checking the token against ${url} ... `);
    try {
      await new OvClient({ url, token, timeoutMs: 30_000 }).getJson('/api/v3/schema/trackor_types');
      console.log('OK');
    } catch (e) {
      console.log('FAILED');
      const status = e instanceof OvHttpError ? e.status : 0;
      console.error(status === 401 ? 'The instance rejected this token. Nothing was saved.' : `${(e as Error).message}. Nothing was saved.`);
      process.exit(1);
    }
    data.hosts[host] = { ...data.hosts[host], token };
  }

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
  console.log(remove ? `Removed the token for ${host} from ~/${HOSTS_FILE}` : `Saved the token for ${host} to ~/${HOSTS_FILE} (mode 600).`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
