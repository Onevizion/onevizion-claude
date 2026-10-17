// Minimal OneVizion REST client. Auth matches onevizion-ide's HttpClient:
// `Authorization: Bearer <access:secret>` (raw, not base64).

import { redact } from './config.ts';

export class OvHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'OvHttpError';
    this.status = status;
  }
}

export interface OvClientOptions {
  url: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class OvClient {
  private readonly url: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OvClientOptions) {
    this.url = opts.url.replace(/\/+$/, '');
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async getJson(endpoint: string): Promise<unknown> {
    const res = await this.request(endpoint, { accept: 'application/json' });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new OvHttpError(res.status, `GET ${endpoint} returned non-JSON content`);
    }
  }

  private async request(endpoint: string, headers: Record<string, string>): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${endpoint}`, {
        headers: { ...headers, Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new OvHttpError(0, redact(`GET ${endpoint} failed: ${(e as Error).message}`, this.token));
    }
    if (!res.ok) {
      const hint = res.status === 401 ? ' (token rejected)' : res.status === 404 ? ' (endpoint not available on this instance)' : '';
      throw new OvHttpError(res.status, `GET ${endpoint} -> HTTP ${res.status}${hint}`);
    }
    return res;
  }
}
