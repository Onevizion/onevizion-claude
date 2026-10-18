// ov_status: what instance this project targets, whether a token is available (never its value),
// what is cached locally, and optionally whether the token works.

import { hostCacheDir, readManifest } from './cache.ts';
import { INSTANCE_FILE, redact, type ResolvedConfig } from './config.ts';
import { OvClient, OvHttpError } from './http.ts';

/** How old a sync may get before status suggests refreshing it. */
export const STALE_DAYS = 14;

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

export async function buildStatus(
  cfg: ResolvedConfig,
  opts: { checkAuth: boolean; fetchImpl?: typeof fetch; setTokenCommand?: string },
): Promise<StatusReport> {
  const cachePath = cfg.host ? hostCacheDir(cfg.projectDir, cfg.host) : null;
  const manifest = cachePath ? readManifest(cachePath) : undefined;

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
      `No API token for ${cfg.host}. Call ov_set_token to open a browser page where the user enters it (never in the chat)` +
        (opts.setTokenCommand ? `; without a browser, the user can run in a terminal: ${opts.setTokenCommand} ${cfg.host}` : '') +
        '.',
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
      if (status === 401) {
        report.next_steps.push(
          cfg.tokenSource === 'hosts.json'
            ? `The token for ${cfg.host} was rejected; call ov_set_token so the user can enter a new one.`
            : `The token for ${cfg.host} was rejected; replace it at its source (${cfg.tokenSource}).`,
        );
      }
    }
  }

  if (cfg.url && cfg.token) {
    if (!manifest) {
      report.next_steps.push('Nothing cached yet: run ov_sync.');
    } else {
      const ageDays = (Date.now() - Date.parse(manifest.updated_at)) / 86_400_000;
      if (ageDays > STALE_DAYS) report.next_steps.push(`Cache is ${Math.floor(ageDays)} days old: consider ov_sync.`);
    }
  }
  return report;
}
