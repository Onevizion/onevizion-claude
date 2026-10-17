// Synthetic fixtures only. Never copy real tenant data (e.g. the OneTeam export) into tests.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { CategoryWriter } from '../src/cache.ts';
import { OvClient } from '../src/http.ts';
import { pathFileName, syncAll } from '../src/sync.ts';

const TOKEN = 'pubKey123:secretKey456';
const HOST = 'demo.onevizion.test';

type Route = (url: URL) => Response | Promise<Response>;

function client(route: Route, calls: string[] = []): OvClient {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    return route(url);
  }) as typeof fetch;
  return new OvClient({ url: `https://${HOST}`, token: TOKEN, fetchImpl });
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const zip = (files: Record<string, string>) => new Response(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));

const TYPES = Array.from({ length: 23 }, (_, i) => ({ id: i, name: `Type${i}`, label: `Type ${i}` }));
const fieldsFor = (name: string) => [
  { id: 1, name: `${name.toUpperCase()}_A`, label: 'A', type: 'Text', field_trackor_type: { name } },
  { id: 2, name: `${name.toUpperCase()}_B`, label: 'B', type: 'Date', field_trackor_type: { name } },
];

const SPEC = {
  openapi: '3.1.0',
  info: { title: 'OneVizion', version: 'v3' },
  servers: [{ url: '/api' }],
  paths: {
    '/v3/trackor_types/{trackor_type}/trackors': {
      get: { summary: 'List trackors', responses: { '200': { $ref: '#/components/responses/ok' } } },
      post: { summary: 'Create trackor' },
    },
    '/v3/fields': { get: { summary: 'Fields' } },
  },
  components: {
    schemas: { 'Get Trackor Response': { type: 'object' }, Field: { type: 'object' } },
    responses: { ok: { description: 'OK' } },
    securitySchemes: { bearer: { type: 'http' } },
  },
};

function happyRoute(opts: { failType?: string; missingDdl?: string[] } = {}): Route {
  return (url) => {
    const p = url.pathname;
    const ddl = p.match(/^\/api\/v3\/schema\/db\/(\w+)$/);
    if (ddl) {
      if (opts.missingDdl?.includes(ddl[1])) return new Response('', { status: 404 });
      return zip({ [`${ddl[1]}_one.sql`]: `CREATE ${ddl[1]} ONE;\n`, 'README.txt': 'skip me', 'nested/evil.sql': 'skip me' });
    }
    if (p === '/api/v3/schema/trackor_types') return json(TYPES);
    if (p === '/api/v3/schema/fields') {
      const names = url.searchParams.getAll('trackor_types');
      if (opts.failType && names.includes(opts.failType)) return new Response('boom', { status: 500 });
      return json(names.flatMap(fieldsFor));
    }
    if (p === '/api/docs/openapi/v3') return json(SPEC);
    return new Response('', { status: 404 });
  };
}

function project(): string {
  return mkdtempSync(join(tmpdir(), 'ov-sync-'));
}

test('full sync writes the onevizion-ide layout, pretty-printed, plus a manifest', async () => {
  const dir = project();
  const calls: string[] = [];
  const out = await syncAll({
    client: client(happyRoute(), calls),
    projectDir: dir,
    url: `https://${HOST}`,
    host: HOST,
    pluginVersion: '9.9.9',
    categories: ['ddl', 'scheme', 'apidefinition'],
  });
  const root = join(dir, '.onevizion', 'cache', HOST);
  assert.equal(out.cache_dir, root);

  // DDL: only flat *.sql entries survive.
  assert.deepEqual(readdirSync(join(root, 'ddl', 'tables')), ['tables_one.sql']);
  assert.deepEqual(out.manifest.categories.ddl?.counts, { tables: 1, views: 1, types: 1, package_specs: 1, package_bodies: 1 });

  // Scheme: 23 types in batches of 10 -> 3 field calls; one pretty file per type.
  assert.equal(calls.filter((c) => c.startsWith('/api/v3/schema/fields')).length, 3);
  const t0 = readFileSync(join(root, 'scheme', 'fields', 'Type0.json'), 'utf8');
  assert.ok(t0.split('\n').length > 5, 'field JSON should be pretty-printed');
  assert.equal(JSON.parse(t0).length, 2);
  assert.equal(out.manifest.categories.scheme?.counts.fields, 46);

  // API definition: index + one file per path + per-schema files.
  const info = JSON.parse(readFileSync(join(root, 'apidefinition', 'info.json'), 'utf8'));
  assert.equal(info.paths.length, 3);
  assert.equal(info.paths[0].filename, 'v3_trackor_types_{trackor_type}_trackors.json');
  assert.ok(existsSync(join(root, 'apidefinition', 'paths', 'v3_fields.json')));
  assert.ok(existsSync(join(root, 'apidefinition', 'components', 'schemas', 'Get Trackor Response.json')));
  assert.ok(existsSync(join(root, 'apidefinition', 'components', 'responses.json')));
  assert.ok(!existsSync(join(root, 'apidefinition', 'components', 'parameters.json')));

  // Manifest and self-ignoring cache.
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.plugin_version, '9.9.9');
  assert.equal(readFileSync(join(dir, '.onevizion', 'cache', '.gitignore'), 'utf8').trim().split('\n').pop(), '*');

  // No staging folders left behind, and the token is nowhere on disk.
  assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('.loading')), []);
  assert.ok(!JSON.stringify(manifest).includes('secretKey456'));
});

test('a failing trackor type is retried alone and reported, not written empty', async () => {
  const dir = project();
  const out = await syncAll({
    client: client(happyRoute({ failType: 'Type13' })),
    projectDir: dir,
    url: `https://${HOST}`,
    host: HOST,
    pluginVersion: '0',
    categories: ['scheme'],
  });
  const scheme = out.manifest.categories.scheme!;
  assert.equal(scheme.status, 'partial');
  assert.deepEqual(scheme.notes, ['fields could not be fetched for: Type13']);
  assert.equal(scheme.counts.field_files, 22);
  const fieldsDir = join(dir, '.onevizion', 'cache', HOST, 'scheme', 'fields');
  assert.ok(!existsSync(join(fieldsDir, 'Type13.json')));
  assert.ok(existsSync(join(fieldsDir, 'Type12.json')));
});

test('missing DDL categories are partial; all missing is unsupported', async () => {
  const partial = await syncAll({
    client: client(happyRoute({ missingDdl: ['package_bodies'] })),
    projectDir: project(),
    url: `https://${HOST}`,
    host: HOST,
    pluginVersion: '0',
    categories: ['ddl'],
  });
  assert.equal(partial.manifest.categories.ddl?.status, 'partial');

  const none = await syncAll({
    client: client(happyRoute({ missingDdl: ['tables', 'views', 'types', 'package_specs', 'package_bodies'] })),
    projectDir: project(),
    url: `https://${HOST}`,
    host: HOST,
    pluginVersion: '0',
    categories: ['ddl'],
  });
  assert.equal(none.manifest.categories.ddl?.status, 'unsupported');
});

test('a failed category keeps the previous copy on disk', async () => {
  const dir = project();
  const args = { projectDir: dir, url: `https://${HOST}`, host: HOST, pluginVersion: '0', categories: ['apidefinition'] as const };
  await syncAll({ ...args, client: client(happyRoute()) });
  const out = await syncAll({ ...args, client: client(() => new Response('oops', { status: 500 })) });
  assert.equal(out.results.apidefinition?.status, 'failed');
  assert.ok(existsSync(join(dir, '.onevizion', 'cache', HOST, 'apidefinition', 'info.json')));
  assert.equal(out.manifest.categories.apidefinition?.status, 'ok');
});

test('a rejected token stops the sync', async () => {
  await assert.rejects(
    syncAll({
      client: client(() => new Response('', { status: 401 })),
      projectDir: project(),
      url: `https://${HOST}`,
      host: HOST,
      pluginVersion: '0',
      categories: ['ddl', 'scheme'],
    }),
    /401/,
  );
});

test('path file names match onevizion-ide', () => {
  assert.equal(pathFileName('/v3/trackors/{id}'), 'v3_trackors_{id}');
});

test('cache writer refuses to escape its folder', () => {
  const w = new CategoryWriter(project(), 'ddl');
  assert.throws(() => w.write('../outside.sql', 'x'), /outside the cache/);
  assert.throws(() => w.write('/etc/passwd', 'x'), /outside the cache/);
  w.abort();
});
