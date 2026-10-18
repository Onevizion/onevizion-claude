// Fallback for when the browser token page can't be used (e.g. an SSH session with no local browser):
// stores a OneVizion API token for one host in ~/.config/onevizion/hosts.json (mode 600).
// Run it yourself in a terminal; the token is read with echo off and never goes through Claude.
//
//   node set-token.mjs <host-or-url>            prompt for the token
//   pbpaste | node set-token.mjs <host-or-url>  read it from stdin
//   node set-token.mjs <host-or-url> --remove   delete the stored token

import { HOSTS_FILE, isTokenShaped, normalizeUrl } from './config.ts';
import { removeToken, saveToken, verifyToken } from './token-store.ts';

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
  const { url, host } = normalizeUrl(target.includes('://') ? target : `https://${target}`);

  if (args.includes('--remove')) {
    removeToken(host);
    console.log(`Removed the token for ${host} from ~/${HOSTS_FILE}`);
    return;
  }

  const token = await readHidden(`API token for ${host} (access:secret, input hidden): `);
  if (!isTokenShaped(token)) {
    console.error('That does not look like an access:secret token. Nothing was saved.');
    process.exit(1);
  }
  process.stdout.write(`Checking the token against ${url} ... `);
  const check = await verifyToken(url, token);
  if (!check.ok) {
    console.log('FAILED');
    console.error(`${check.reason} Nothing was saved.`);
    process.exit(1);
  }
  console.log('OK');
  saveToken(host, token);
  console.log(`Saved the token for ${host} to ~/${HOSTS_FILE} (mode 600).`);
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
