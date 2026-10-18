// Downloads the read-only artifacts into the local cache. Endpoints and file layout follow
// onevizion-ide (src/ddl, src/scheme, src/apidefinition) so the imported guides' paths still hold,
// with two deliberate changes: JSON is pretty-printed (so grep returns lines, not whole files), and
// a failed trackor type is listed in the manifest instead of being written as an empty file.

import { unzipSync } from 'fflate';
import {
  CategoryWriter,
  ensureCacheSelfIgnored,
  hostCacheDir,
  readManifest,
  safeFileName,
  writeManifest,
  type Category,
  type CategoryManifest,
  type Manifest,
} from './cache.ts';
import { syncComponents } from './components.ts';
import { OvHttpError, type OvClient } from './http.ts';

export const DDL_SUBCATEGORIES = ['tables', 'views', 'types', 'package_specs', 'package_bodies'] as const;
const FIELD_BATCH_SIZE = 10;
const FIELD_CONCURRENCY = 4;
const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'] as const;

const isNotFound = (e: unknown) => e instanceof OvHttpError && e.status === 404;
const now = () => new Date().toISOString();

// ---------------------------------------------------------------- DDL

export async function syncDdl(client: OvClient, w: CategoryWriter): Promise<CategoryManifest> {
  const counts: Record<string, number> = {};
  const notes: string[] = [];
  const results = await Promise.allSettled(
    DDL_SUBCATEGORIES.map(async (sub) => ({ sub, zip: await client.getBytes(`/api/v3/schema/db/${sub}`) })),
  );
  let unsupported = 0;
  for (const [i, r] of results.entries()) {
    const sub = DDL_SUBCATEGORIES[i];
    if (r.status === 'rejected') {
      if (isNotFound(r.reason)) {
        unsupported++;
        notes.push(`${sub}: not available on this instance`);
        continue;
      }
      throw r.reason;
    }
    const entries = unzipSync(r.value.zip);
    let n = 0;
    for (const [name, bytes] of Object.entries(entries)) {
      // Flat list of *.sql only; anything with a path component is rejected, as in onevizion-ide.
      if (!name.toLowerCase().endsWith('.sql') || name.includes('/') || name.includes('\\')) continue;
      w.write(`${sub}/${safeFileName(name)}`, bytes);
      n++;
    }
    counts[sub] = n;
  }
  if (unsupported === DDL_SUBCATEGORIES.length) return { status: 'unsupported', synced_at: now(), counts, notes };
  return { status: unsupported ? 'partial' : 'ok', synced_at: now(), counts, ...(notes.length ? { notes } : {}) };
}

// ---------------------------------------------------------------- Trackor scheme

interface TrackorType {
  name: string;
  [k: string]: unknown;
}
interface Field {
  field_trackor_type?: { name?: string };
  [k: string]: unknown;
}

async function pool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

export async function syncScheme(client: OvClient, w: CategoryWriter): Promise<CategoryManifest> {
  let types: TrackorType[];
  try {
    types = (await client.getJson('/api/v3/schema/trackor_types')) as TrackorType[];
  } catch (e) {
    if (isNotFound(e)) return { status: 'unsupported', synced_at: now(), counts: {}, notes: ['schema endpoints not available'] };
    throw e;
  }
  if (!Array.isArray(types)) throw new Error('/api/v3/schema/trackor_types did not return an array');
  w.writeJson('trackor_types.json', types);

  const names = types.map((t) => t.name).filter((n): n is string => typeof n === 'string' && n !== '');
  const byType = new Map<string, Field[]>(names.map((n) => [n, []]));
  const failed: string[] = [];

  const fetchFields = async (batch: string[]) =>
    (await client.getJson('/api/v3/schema/fields', batch.map((n) => ['trackor_types', n]))) as Field[];
  const collect = (fields: Field[]) => {
    for (const f of fields) {
      const t = f.field_trackor_type?.name;
      if (t && byType.has(t)) byType.get(t)!.push(f);
    }
  };

  const batches: string[][] = [];
  for (let i = 0; i < names.length; i += FIELD_BATCH_SIZE) batches.push(names.slice(i, i + FIELD_BATCH_SIZE));

  await pool(batches, FIELD_CONCURRENCY, async (batch) => {
    try {
      collect(await fetchFields(batch));
    } catch (e) {
      if (e instanceof OvHttpError && e.status === 401) throw e;
      // One bad type can fail a whole batch; retry its members one at a time.
      for (const name of batch) {
        try {
          collect(await fetchFields([name]));
        } catch (inner) {
          if (inner instanceof OvHttpError && inner.status === 401) throw inner;
          failed.push(name);
        }
      }
    }
  });

  let fieldCount = 0;
  for (const name of names) {
    if (failed.includes(name)) continue;
    const fields = byType.get(name)!;
    fieldCount += fields.length;
    w.writeJson(`fields/${safeFileName(name)}.json`, fields);
  }
  const notes = failed.length ? [`fields could not be fetched for: ${failed.sort().join(', ')}`] : undefined;
  return {
    status: failed.length ? 'partial' : 'ok',
    synced_at: now(),
    counts: { trackor_types: names.length, field_files: names.length - failed.length, fields: fieldCount },
    ...(notes ? { notes } : {}),
  };
}

// ---------------------------------------------------------------- OpenAPI definition

interface OpenApiSpec {
  openapi?: string;
  info?: { version?: string; [k: string]: unknown };
  servers?: unknown[];
  tags?: unknown[];
  paths?: Record<string, Record<string, { summary?: string; description?: string } | unknown>>;
  components?: {
    schemas?: Record<string, unknown>;
    parameters?: Record<string, unknown>;
    responses?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
}

/** `/v3/trackors/{id}` -> `v3_trackors_{id}` (onevizion-ide's naming, which the guides reference). */
export function pathFileName(pathKey: string): string {
  return safeFileName(pathKey.replace(/\//g, '_').replace(/^_/, ''));
}

export async function syncApiDefinition(client: OvClient, w: CategoryWriter): Promise<CategoryManifest> {
  let spec: OpenApiSpec;
  try {
    spec = (await client.getJson('/api/docs/openapi/v3')) as OpenApiSpec;
  } catch (e) {
    if (isNotFound(e)) return { status: 'unsupported', synced_at: now(), counts: {}, notes: ['OpenAPI endpoint not available'] };
    throw e;
  }
  if (!spec || typeof spec !== 'object' || !spec.openapi) throw new Error('/api/docs/openapi/v3 did not return an OpenAPI document');

  if (spec.servers?.length) w.writeJson('servers.json', spec.servers);
  if (spec.tags?.length) w.writeJson('tags.json', spec.tags);

  const index: Array<{ path: string; method: string; summary?: string; description?: string; filename: string }> = [];
  for (const [pathKey, item] of Object.entries(spec.paths ?? {})) {
    const filename = `${pathFileName(pathKey)}.json`;
    w.writeJson(`paths/${filename}`, { path: pathKey, methods: item });
    for (const m of HTTP_METHODS) {
      const op = (item as Record<string, { summary?: string; description?: string } | undefined>)[m];
      if (op) index.push({ path: pathKey, method: m.toUpperCase(), summary: op.summary, description: op.description, filename });
    }
  }

  const comps = spec.components ?? {};
  for (const [name, schema] of Object.entries(comps.schemas ?? {})) {
    w.writeJson(`components/schemas/${safeFileName(name)}.json`, schema);
  }
  for (const key of ['parameters', 'responses', 'securitySchemes'] as const) {
    const v = comps[key];
    if (v && Object.keys(v).length) w.writeJson(`components/${key}.json`, v);
  }
  w.writeJson('info.json', { openapi: spec.openapi, info: spec.info, paths: index });

  return {
    status: 'ok',
    synced_at: now(),
    counts: {
      paths: Object.keys(spec.paths ?? {}).length,
      operations: index.length,
      schemas: Object.keys(comps.schemas ?? {}).length,
    },
  };
}

// ---------------------------------------------------------------- orchestration

const SYNCERS: Record<Category, (c: OvClient, w: CategoryWriter) => Promise<CategoryManifest>> = {
  ddl: syncDdl,
  scheme: syncScheme,
  apidefinition: syncApiDefinition,
  components: syncComponents,
};

export interface SyncOutcome {
  cache_dir: string;
  results: Partial<Record<Category, CategoryManifest | { status: 'failed'; error: string }>>;
  manifest: Manifest;
}

export async function syncAll(opts: {
  client: OvClient;
  projectDir: string;
  url: string;
  host: string;
  pluginVersion: string;
  categories: readonly Category[];
}): Promise<SyncOutcome> {
  const hostDir = hostCacheDir(opts.projectDir, opts.host);
  ensureCacheSelfIgnored(opts.projectDir);

  // Categories run one after another: the instance is shared, and DDL already fans out 5 ways.
  const results: SyncOutcome['results'] = {};
  for (const cat of opts.categories) {
    const writer = new CategoryWriter(hostDir, cat);
    try {
      const m = await SYNCERS[cat](opts.client, writer);
      if (m.status === 'unsupported') writer.abort();
      else writer.commit();
      results[cat] = m;
    } catch (e) {
      writer.abort();
      // A rejected token fails every category the same way; stop rather than repeat it.
      if (e instanceof OvHttpError && e.status === 401) throw e;
      results[cat] = { status: 'failed', error: (e as Error).message };
    }
  }

  const manifest: Manifest = readManifest(hostDir) ?? {
    host: opts.host,
    url: opts.url,
    plugin_version: opts.pluginVersion,
    updated_at: now(),
    categories: {},
  };
  manifest.url = opts.url;
  manifest.plugin_version = opts.pluginVersion;
  manifest.updated_at = now();
  for (const [cat, r] of Object.entries(results) as Array<[Category, CategoryManifest | { status: 'failed' }]>) {
    // A failed category keeps its previous (still on-disk) manifest entry.
    if (r.status !== 'failed') manifest.categories[cat] = r as CategoryManifest;
  }
  writeManifest(hostDir, manifest);
  return { cache_dir: hostDir, results, manifest };
}
