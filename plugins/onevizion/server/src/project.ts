// Per-project setup: .onevizion/instance.json (committed, URL only) and the .gitignore entry for the cache.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INSTANCE_FILE, normalizeUrl, type InstanceFile } from './config.ts';
import { CACHE_DIR, ensureCacheSelfIgnored } from './cache.ts';

export interface ConnectResult {
  instance_file: string;
  url: string;
  host: string;
  protected: boolean;
  previous_url: string | null;
  gitignore: 'added' | 'present' | 'no-git-repo';
}

const GITIGNORE_LINE = `${CACHE_DIR.split('\\').join('/')}/`;

export function connectProject(projectDir: string, rawUrl: string, protectedFlag?: boolean): ConnectResult {
  const { url, host } = normalizeUrl(rawUrl);
  const path = join(projectDir, INSTANCE_FILE);

  let previous: Partial<InstanceFile> = {};
  if (existsSync(path)) {
    try {
      previous = JSON.parse(readFileSync(path, 'utf8')) as Partial<InstanceFile>;
    } catch {
      previous = {};
    }
  }
  const isProtected = protectedFlag ?? (previous.url && normalizeUrl(previous.url).host === host ? previous.protected === true : false);

  const data: InstanceFile = { url };
  if (isProtected) data.protected = true;
  mkdirSync(join(projectDir, '.onevizion'), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');

  ensureCacheSelfIgnored(projectDir);
  return {
    instance_file: path,
    url,
    host,
    protected: isProtected,
    previous_url: typeof previous.url === 'string' ? previous.url : null,
    gitignore: ensureGitignore(projectDir),
  };
}

function ensureGitignore(projectDir: string): ConnectResult['gitignore'] {
  if (!existsSync(join(projectDir, '.git'))) return 'no-git-repo';
  const gi = join(projectDir, '.gitignore');
  const current = existsSync(gi) ? readFileSync(gi, 'utf8') : '';
  const lines = current.split(/\r?\n/).map((l) => l.trim());
  if (lines.some((l) => l === GITIGNORE_LINE || l === GITIGNORE_LINE.slice(0, -1) || l === '/' + GITIGNORE_LINE)) {
    return 'present';
  }
  const prefix = current === '' || current.endsWith('\n') ? '' : '\n';
  appendFileSync(gi, `${prefix}# OneVizion artifact cache (onevizion Claude plugin)\n${GITIGNORE_LINE}\n`);
  return 'added';
}
