// ov_status: what instance this project targets, whether a token is available (never its value),
// what is cached locally, and optionally whether the token works.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INSTANCE_FILE, redact, type ResolvedConfig } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';

export const CACHE_DIR = join('.onevizion', 'cache');

export interface StatusReport {
  project_dir: string;
  instance: {
    url: string | null;
    host: string | null;
    source: string;
    protected: boolean;
  };
  token: {
    available: boolean;
    source: string;
    lookup_order: string[];
  };
  cache: {
    path: string | null;
    synced: boolean;
    manifest?: unknown;
  };
  auth_check?: {
    ok: boolean;
    detail: string;
  };
  warnings: string[];
  next_steps: string[];
}

function readManifest(path: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

export async function buildStatus(
  cfg: ResolvedConfig,
  opts: { checkAuth: boolean; fetchImpl?: typeof fetch },
): Promise<StatusReport> {
  const cachePath = cfg.host ? join(cfg.projectDir, CACHE_DIR, cfg.host) : null;
  const manifest = cachePath ? readManifest(join(cachePath, 'manifest.json')) : undefined;

  const report: StatusReport = {
    project_dir: cfg.projectDir,
    instance: { url: cfg.url, host: cfg.host, source: cfg.urlSource, protected: cfg.protected },
    token: {
      available: cfg.token !== null,
      source: cfg.tokenSource,
      lookup_order: cfg.host
        ? [`env ${cfg.tokenEnvVar}`, `~/.config/onevizion/hosts.json hosts["${cfg.host}"].token`, 'plugin userConfig api_token (default_url host only)']
        : [],
    },
    cache: { path: cachePath, synced: manifest !== undefined, ...(manifest !== undefined ? { manifest } : {}) },
    warnings: [...cfg.warnings],
    next_steps: [],
  };

  if (!cfg.url) {
    report.next_steps.push(`Create ${INSTANCE_FILE} with {"url": "https://<instance>.onevizion.com"}, or set the plugin's default_url option.`);
  } else if (!cfg.token) {
    report.next_steps.push(
      `No API token for ${cfg.host}. Provide one via any source in token.lookup_order; never paste a token into the chat.`,
    );
  }

  if (opts.checkAuth && cfg.url && cfg.token) {
    const client = new OvClient({ url: cfg.url, token: cfg.token, timeoutMs: 30_000, fetchImpl: opts.fetchImpl });
    try {
      const types = await client.getJson('/api/v3/schema/trackor_types');
      const count = Array.isArray(types) ? types.length : 0;
      report.auth_check = { ok: true, detail: `GET /api/v3/schema/trackor_types returned ${count} trackor types` };
    } catch (e) {
      const status = e instanceof OvHttpError ? e.status : 0;
      report.auth_check = { ok: false, detail: redact((e as Error).message, cfg.token) };
      if (status === 401) report.next_steps.push(`The token for ${cfg.host} was rejected; replace it at its source (${cfg.tokenSource}).`);
    }
  }

  if (cfg.url && cfg.token && !report.cache.synced) {
    report.next_steps.push('Nothing cached yet. Sync arrives in Phase 1 (ov_sync).');
  }
  return report;
}
