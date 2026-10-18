// ~/.config/onevizion/hosts.json: per-host API tokens, mode 600. Read by config.ts; written by the
// browser token page (token-page.ts) and the set-token CLI fallback.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HOSTS_FILE } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';

interface HostsFile {
  hosts: Record<string, { token?: string }>;
}

function load(path: string): HostsFile {
  if (!existsSync(path)) return { hosts: {} };
  const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<HostsFile>;
  return { ...data, hosts: data.hosts ?? {} };
}

function store(path: string, data: HostsFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function hostsPath(homeDir: string = homedir()): string {
  return join(homeDir, HOSTS_FILE);
}

export function saveToken(host: string, token: string, homeDir?: string): string {
  const path = hostsPath(homeDir);
  const data = load(path);
  data.hosts[host] = { ...data.hosts[host], token };
  store(path, data);
  return path;
}

export function removeToken(host: string, homeDir?: string): string {
  const path = hostsPath(homeDir);
  const data = load(path);
  delete data.hosts[host];
  store(path, data);
  return path;
}

export type VerifyResult = { ok: true; trackorTypes: number } | { ok: false; reason: string };

/** One authenticated GET; never echoes the token. */
export async function verifyToken(url: string, token: string, fetchImpl?: typeof fetch): Promise<VerifyResult> {
  try {
    const types = await new OvClient({ url, token, timeoutMs: 30_000, fetchImpl }).getJson('/api/v3/schema/trackor_types');
    return { ok: true, trackorTypes: Array.isArray(types) ? types.length : 0 };
  } catch (e) {
    if (e instanceof OvHttpError && e.status === 401) return { ok: false, reason: 'The instance rejected this token.' };
    if (e instanceof OvHttpError && e.status === 403) return { ok: false, reason: 'This token is not allowed to read the schema API.' };
    return { ok: false, reason: (e as Error).message };
  }
}
