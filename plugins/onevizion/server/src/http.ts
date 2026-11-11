// Minimal OneVizion REST client. Auth matches onevizion-ide's HttpClient:
// `Authorization: Bearer <access:secret>` (raw, not base64), and `accept: application/json` on
// every request, ZIP endpoints included, because that is what the instance is known to accept.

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

export type QueryParams = Array<[string, string]>;

export class OvClient {
  private readonly url: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OvClientOptions) {
    this.url = opts.url.replace(/\/+$/, '');
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async getJson(endpoint: string, query?: QueryParams): Promise<unknown> {
    const res = await this.request(endpoint, query);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new OvHttpError(res.status, `GET ${endpoint} returned non-JSON content`);
    }
  }

  /** GET JSON and also return the response headers (e.g. X-Total-Count on trackor reads). */
  async getJsonWithHeaders(endpoint: string, query?: QueryParams): Promise<{ body: unknown; headers: Headers }> {
    const res = await this.request(endpoint, query);
    const text = await res.text();
    try {
      return { body: JSON.parse(text), headers: res.headers };
    } catch {
      throw new OvHttpError(res.status, `GET ${endpoint} returned non-JSON content`);
    }
  }

  /**
   * POST with parameters in the query string and an empty multipart/form-data body, which is how
   * endpoints such as POST /api/v3/chats/{id}/messages take their input.
   */
  async postQueryForm(endpoint: string, query: QueryParams): Promise<unknown> {
    const res = await this.request(endpoint, query, { method: 'POST', form: new FormData() });
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new OvHttpError(res.status, `POST ${endpoint} returned non-JSON content`);
    }
  }

  async getBytes(endpoint: string): Promise<Uint8Array> {
    const res = await this.request(endpoint);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** POST a JSON body and return the response as text (the component export answers with XML). */
  async postJsonForText(endpoint: string, body: unknown, timeoutMs?: number): Promise<string> {
    const res = await this.request(endpoint, undefined, { method: 'POST', body: JSON.stringify(body), timeoutMs });
    return res.text();
  }

  private async request(
    endpoint: string,
    query?: QueryParams,
    opts: { method?: 'GET' | 'POST'; body?: string; form?: FormData; timeoutMs?: number } = {},
  ): Promise<Response> {
    const method = opts.method ?? 'GET';
    const qs = query && query.length ? `?${new URLSearchParams(query).toString()}` : '';
    const headers: Record<string, string> = { accept: 'application/json', Authorization: `Bearer ${this.token}` };
    // A FormData body sets its own multipart Content-Type (with boundary).
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${endpoint}${qs}`, {
        method,
        headers,
        body: opts.form ?? opts.body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      throw new OvHttpError(0, redact(`${method} ${endpoint} failed: ${(e as Error).message}`, this.token));
    }
    if (!res.ok) {
      const hint =
        res.status === 401
          ? ' (token rejected)'
          : res.status === 403
            ? ' (this token lacks permission)'
            : res.status === 404
              ? ' (endpoint not available on this instance)'
              : '';
      throw new OvHttpError(res.status, `${method} ${endpoint} -> HTTP ${res.status}${hint}`);
    }
    return res;
  }
}
