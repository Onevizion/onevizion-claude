// Resolves which OneVizion instance this project targets and where its API token comes from.
//
// Instance: <project>/.onevizion/instance.json  ->  plugin userConfig default_url.
// Token (PLAN.md D3), first hit wins:
//   1. env OV_TOKEN_<HOST_SLUG>                  e.g. OV_TOKEN_ONETEAM_ONEVIZION_COM
//   2. ~/.config/onevizion/hosts.json            {"hosts": {"<host>": {"token": "access:secret"}}}
//   3. plugin userConfig api_token               only when the instance IS the default_url host
//
// The token value never leaves this module except through ResolvedConfig.token, which callers
// must only use for the Authorization header. Everything user-facing goes through describe().

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface InstanceFile {
  url: string;
  protected?: boolean;
}

export type UrlSource = 'instance.json' | 'userConfig default_url' | 'none';
export type TokenSource = 'env' | 'hosts.json' | 'userConfig api_token' | 'none';

export interface ResolvedConfig {
  projectDir: string;
  url: string | null;
  host: string | null;
  urlSource: UrlSource;
  protected: boolean;
  token: string | null;
  tokenSource: TokenSource;
  tokenEnvVar: string | null;
  warnings: string[];
}

export interface ConfigInputs {
  env: NodeJS.ProcessEnv;
  projectDir: string;
  homeDir: string;
}

export function defaultInputs(): ConfigInputs {
  return {
    env: process.env,
    projectDir: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    homeDir: homedir(),
  };
}

export const INSTANCE_FILE = join('.onevizion', 'instance.json');
export const HOSTS_FILE = join('.config', 'onevizion', 'hosts.json');

// An unset plugin option may reach us as the literal placeholder or as an empty string.
function optionValue(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const v = raw.trim();
  if (v === '' || v.startsWith('${')) return null;
  return v;
}

export function normalizeUrl(raw: string): { url: string; host: string } {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    // Don't echo the input: a pasted access:secret token parses as protocol "access:".
    throw new Error('URL must start with https:// or http://');
  }
  return { url: `${parsed.protocol}//${parsed.host}`, host: parsed.host.toLowerCase() };
}

export function hostEnvVar(host: string): string {
  return `OV_TOKEN_${host.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

export function isTokenShaped(token: string): boolean {
  const parts = token.split(':');
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function fileExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

export function resolveConfig(inputs: ConfigInputs = defaultInputs()): ResolvedConfig {
  const { env, projectDir, homeDir } = inputs;
  const warnings: string[] = [];
  const result: ResolvedConfig = {
    projectDir,
    url: null,
    host: null,
    urlSource: 'none',
    protected: false,
    token: null,
    tokenSource: 'none',
    tokenEnvVar: null,
    warnings,
  };

  const defaultUrlRaw = optionValue(env.OV_DEFAULT_URL);
  let defaultHost: string | null = null;
  if (defaultUrlRaw) {
    try {
      defaultHost = normalizeUrl(defaultUrlRaw).host;
    } catch (e) {
      warnings.push(`userConfig default_url is not a valid URL: ${(e as Error).message}`);
    }
  }

  // Instance selection.
  const instancePath = join(projectDir, INSTANCE_FILE);
  if (fileExists(instancePath)) {
    try {
      const data = readJson(instancePath) as Partial<InstanceFile>;
      if (typeof data.url !== 'string') throw new Error('missing "url"');
      const n = normalizeUrl(data.url);
      result.url = n.url;
      result.host = n.host;
      result.urlSource = 'instance.json';
      result.protected = data.protected === true;
      if ('token' in (data as object)) {
        warnings.push(`${INSTANCE_FILE} contains a "token" key. It is ignored; remove it, this file is meant to be committed.`);
      }
    } catch (e) {
      warnings.push(`${INSTANCE_FILE} is invalid: ${(e as Error).message}`);
    }
  }
  if (!result.url && defaultUrlRaw && defaultHost) {
    const n = normalizeUrl(defaultUrlRaw);
    result.url = n.url;
    result.host = n.host;
    result.urlSource = 'userConfig default_url';
  }
  if (!result.host) return result;

  // Token resolution.
  const envVar = hostEnvVar(result.host);
  result.tokenEnvVar = envVar;
  const fromEnv = optionValue(env[envVar]);
  if (fromEnv) {
    result.token = fromEnv;
    result.tokenSource = 'env';
  }

  if (!result.token) {
    const hostsPath = join(homeDir, HOSTS_FILE);
    if (fileExists(hostsPath)) {
      try {
        if (process.platform !== 'win32' && (statSync(hostsPath).mode & 0o077) !== 0) {
          warnings.push(`~/${HOSTS_FILE} is readable by other users; run: chmod 600 ~/${HOSTS_FILE}`);
        }
        const data = readJson(hostsPath) as { hosts?: Record<string, { token?: unknown }> };
        const entry = data.hosts?.[result.host];
        if (entry && typeof entry.token === 'string' && entry.token.trim()) {
          result.token = entry.token.trim();
          result.tokenSource = 'hosts.json';
        }
      } catch (e) {
        warnings.push(`~/${HOSTS_FILE} is invalid: ${(e as Error).message}`);
      }
    }
  }

  if (!result.token) {
    const defaultToken = optionValue(env.OV_DEFAULT_TOKEN);
    // Never send the default token to a host other than the one it was configured for.
    if (defaultToken && defaultHost === result.host) {
      result.token = defaultToken;
      result.tokenSource = 'userConfig api_token';
    }
  }

  if (result.token && !isTokenShaped(result.token)) {
    warnings.push(`token from ${result.tokenSource} is not in access:secret form`);
  }
  return result;
}

/** Removes any occurrence of the token (or either half of it) from text bound for the model. */
export function redact(text: string, token: string | null): string {
  if (!token) return text;
  let out = text;
  for (const secret of [token, ...token.split(':')]) {
    if (secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}
