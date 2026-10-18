// A one-time local web page where the user pastes their API token, so it goes browser -> this server
// -> ~/.config/onevizion/hosts.json and never through the chat.
//
// Safety: bound to 127.0.0.1 only; an unguessable path; Host and Origin checks (DNS-rebinding and
// cross-site POST protection); strict CSP; small body limit; a few attempts; closes itself after a
// successful save or when it expires.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isTokenShaped } from './config.ts';
import type { VerifyResult } from './token-store.ts';

export type PageOutcome =
  | { status: 'saved'; trackorTypes: number; storedIn: string }
  | { status: 'expired' }
  | { status: 'closed' };

export interface TokenPageOptions {
  host: string;
  url: string;
  verify: (token: string) => Promise<VerifyResult>;
  save: (token: string) => string;
  ttlMs?: number;
  maxAttempts?: number;
}

export interface TokenPage {
  pageUrl: string;
  outcome: Promise<PageOutcome>;
  close(): void;
}

const MAX_BODY = 8 * 1024;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function renderPage(host: string, scriptNonce: string): string {
  const h = escapeHtml(host);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Claude to OneVizion</title>
<style nonce="${scriptNonce}">
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#5b6476;--line:#d9dde5;--accent:#2563eb;--ok:#15803d;--err:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1b2029;--fg:#e8ebf1;--muted:#9aa3b5;--line:#2c3340;--accent:#60a5fa;--ok:#4ade80;--err:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;min-height:100vh;padding:16px}
main{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px;max-width:460px;width:100%}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;color:var(--muted)}code{font-size:13px}
.host{font-weight:600;color:var(--fg)}label{display:block;font-weight:600;margin-bottom:6px}
input{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:var(--fg);font:14px ui-monospace,Menlo,monospace}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button{margin-top:14px;width:100%;padding:10px;border:0;border-radius:8px;background:var(--accent);color:#fff;font-weight:600;font-size:15px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}#msg{margin-top:14px;min-height:1.5em}.ok{color:var(--ok)}.err{color:var(--err)}
small{display:block;margin-top:18px;color:var(--muted)}
</style></head><body><main>
<h1>Connect Claude to OneVizion</h1>
<p>Instance: <span class="host">${h}</span></p>
<form id="f" autocomplete="off">
<label for="t">API token</label>
<input id="t" type="password" placeholder="access:secret" spellcheck="false" autocomplete="off" required autofocus>
<button id="b" type="submit">Save &amp; verify</button>
</form>
<div id="msg" role="status" aria-live="polite"></div>
<small>Use an API token for your OneVizion user, entered as <code>access:secret</code>. It is checked against ${h},
then saved on this computer in <code>~/.config/onevizion/hosts.json</code>, readable only by you. It is not sent to Claude.</small>
</main>
<script nonce="${scriptNonce}">
const f=document.getElementById('f'),t=document.getElementById('t'),b=document.getElementById('b'),m=document.getElementById('msg');
f.addEventListener('submit',async(e)=>{e.preventDefault();b.disabled=true;m.className='';m.textContent='Checking with the instance\\u2026';
try{const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:t.value})});
const j=await r.json();if(j.ok){t.value='';f.remove();m.className='ok';m.textContent='\\u2714 '+j.message+' You can close this tab and go back to Claude.';}
else{m.className='err';m.textContent=j.message;b.disabled=!!j.final;}}catch(err){m.className='err';m.textContent='This page has closed. Ask Claude to open a new one.';}});
</script></body></html>`;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res, rej) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        rej(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });
}

/** Opens the page in the default browser. Set OV_NO_BROWSER=1 to skip (e.g. headless or SSH sessions). */
export function openBrowser(url: string): boolean {
  if (process.env.OV_NO_BROWSER) return false;
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function startTokenPage(opts: TokenPageOptions): Promise<TokenPage> {
  const secret = randomBytes(24).toString('hex');
  const path = `/connect/${secret}`;
  const maxAttempts = opts.maxAttempts ?? 5;
  let attempts = 0;
  let settle!: (o: PageOutcome) => void;
  const outcome = new Promise<PageOutcome>((r) => (settle = r));
  let server: Server;
  let origin = '';
  let finished = false;

  const finish = (o: PageOutcome, delayMs = 0) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    settle(o);
    setTimeout(() => server.close(), delayMs).unref();
  };

  const send = (res: ServerResponse, status: number, type: string, body: string, nonce?: string) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': nonce
        ? `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`
        : "default-src 'none'; frame-ancestors 'none'",
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, v: unknown) => send(res, status, 'application/json', JSON.stringify(v));

  server = createServer(async (req, res) => {
    // Only answer requests addressed to exactly this loopback origin, on exactly this path.
    if (req.headers.host !== origin.slice('http://'.length) || (req.url ?? '').split('?')[0] !== path || finished) {
      send(res, 404, 'text/plain', 'Not found');
      return;
    }
    if (req.method === 'GET') {
      const nonce = randomBytes(16).toString('base64');
      send(res, 200, 'text/html; charset=utf-8', renderPage(opts.host, nonce), nonce);
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, 'text/plain', 'Method not allowed');
      return;
    }
    if (req.headers.origin !== origin || !(req.headers['content-type'] ?? '').startsWith('application/json')) {
      json(res, 403, { ok: false, message: 'Request refused.' });
      return;
    }
    let token = '';
    try {
      token = String((JSON.parse(await readBody(req)) as { token?: unknown }).token ?? '').trim();
    } catch {
      json(res, 400, { ok: false, message: 'Could not read the request.' });
      return;
    }
    if (!isTokenShaped(token)) {
      json(res, 200, { ok: false, message: 'That does not look like an access:secret token.' });
      return;
    }
    attempts++;
    const check = await opts.verify(token);
    if (!check.ok) {
      const final = attempts >= maxAttempts;
      json(res, 200, { ok: false, final, message: final ? `${check.reason} Too many attempts; ask Claude to open a new page.` : `${check.reason} Nothing was saved.` });
      if (final) finish({ status: 'closed' }, 500);
      return;
    }
    const storedIn = opts.save(token);
    json(res, 200, { ok: true, message: `Verified (${check.trackorTypes} trackor types) and saved.` });
    finish({ status: 'saved', trackorTypes: check.trackorTypes, storedIn }, 1000);
  });

  const timer = setTimeout(() => finish({ status: 'expired' }), opts.ttlMs ?? 10 * 60_000);
  timer.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve({ pageUrl: `${origin}${path}`, outcome, close: () => finish({ status: 'closed' }) });
    });
  });
}
