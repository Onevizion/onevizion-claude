// Tenant code: the instance's own DB Packages, Rules, Reports and Menu App widgets, fetched with
// POST /api/v3/components/exports/run (what onevizion-ide's tree views use) and written as files.
//
// Layout under components/ (rules keep onevizion-ide's names, which GUIDE_DATABASE.md references):
//   db_packages/<PKG_NAME>/<PKG_NAME>_SPEC.sql, _BODY.sql
//   rules/<RULE_ID>/<RULE_ID>_SQL.sql, <RULE_ID>_metadata.json
//   reports/<REPORT_FILE_ID>/<REPORT_SQL_ID>.sql
//   menu_apps/<APPLICATION_ID>/<MENU_ITEM_ID>-html.html, <MENU_ITEM_ID>-param-<i>.sql
//   <type>/index.json   names and ids -> files, for lookup without opening every folder
//
// Deliberate differences from onevizion-ide's mappers: CDATA and attribute-carrying text are read
// (the extension drops them), a class-6 rule with no HTTP call is listed instead of vanishing,
// rule metadata only loses whitespace "#text" noise, and both WIDGET and EXTERNAL_WIDGET are read.

import { XMLParser } from 'fast-xml-parser';
import { safeFileName, type CategoryManifest, type CategoryWriter } from './cache.ts';
import { OvHttpError, type OvClient } from './http.ts';

type Node = Record<string, unknown>;

export const COMPONENT_TYPES = ['db_packages', 'rules', 'reports', 'menu_apps'] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];

const EXPORTS: Record<ComponentType, { componentType: string; filename: string }> = {
  db_packages: { componentType: 'DB_PACKAGE', filename: 'db_packages.xml' },
  rules: { componentType: 'RULE', filename: 'rules.xml' },
  reports: { componentType: 'REPORT', filename: 'reports.xml' },
  menu_apps: { componentType: 'APPLICATION', filename: 'menu_applications.xml' },
};

const EXPORT_TIMEOUT_MS = 5 * 60_000;

export const RULE_CLASSES: Record<number, string> = {
  [-1]: 'Automation',
  0: 'Service',
  1: 'PL/SQL',
  2: 'Geocoding',
  3: 'Zip EFiles',
  5: 'Copy EFile',
  6: 'HTTP Call',
  7: 'Forward Geocoding',
  8: 'Tower Diagram',
  9: 'Map Snippet',
  12: 'Tower Profile',
  13: 'Process Notifications',
  14: 'AI Request',
  15: 'MS Azure AI Request',
};

const REPORT_FORMATS: Record<number, string> = { 1: 'Pdf', 2: 'Excel', 5: 'Csv', 8: 'Excel Submit', 9: 'Excel Screenshot', 12: 'Word' };
const EXCEL_FORMATS = new Set([2, 8, 9]);

export function parseExport(xml: string): Node {
  const parser = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    trimValues: false,
    cdataPropName: '__cdata',
    htmlEntities: true,
    processEntities: { maxTotalExpansions: Infinity } as never,
  });
  return parser.parse(xml) as Node;
}

/** Text content of a parsed element, whether plain, CDATA, or carrying attributes. */
export function text(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(text).join('');
  const n = v as Node;
  if ('__cdata' in n || '#text' in n) return text(n.__cdata) + (typeof n['#text'] === 'string' && n['#text'].trim() ? n['#text'] : '');
  return '';
}

export function list(v: unknown): Node[] {
  if (v == null || typeof v === 'string') return [];
  return (Array.isArray(v) ? v : [v]).filter((x): x is Node => typeof x === 'object' && x !== null);
}

const child = (n: unknown, key: string): unknown => (n && typeof n === 'object' && !Array.isArray(n) ? (n as Node)[key] : undefined);

function items(doc: Node, rootKey: string, itemKey: string): Node[] {
  return list(child(child(child(doc, 'COMPONENTS'), rootKey), itemKey));
}

/** Deep copy without whitespace-only "#text" keys; CDATA is folded back to plain text. */
function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean);
  if (v && typeof v === 'object') {
    const n = v as Node;
    if ('__cdata' in n && Object.keys(n).every((k) => k === '__cdata' || k === '#text')) return text(n);
    const out: Node = {};
    for (const [k, val] of Object.entries(n)) {
      if (k === '#text' && typeof val === 'string' && !val.trim()) continue;
      out[k] = clean(val);
    }
    return out;
  }
  return v;
}

const hasCode = (s: string) => s.trim() !== '';

// ---------------------------------------------------------------- per-type writers

interface TypeResult {
  count: number;
  files: number;
  notes: string[];
}

function writeDbPackages(doc: Node, w: CategoryWriter): TypeResult {
  const index: unknown[] = [];
  let files = 0;
  const notes: string[] = [];
  for (const it of items(doc, 'DB_PACKAGES', 'DB_PACKAGES_ITEM')) {
    const id = text(it.DB_PACKAGE_ID);
    const name = text(it.PKG_NAME) || `package_${id}`;
    const dir = `db_packages/${safeFileName(name)}`;
    const written: string[] = [];
    for (const [key, suffix] of [['DB_PACKAGE_SPEC', 'SPEC'], ['DB_PACKAGE_BODY', 'BODY']] as const) {
      const code = text(it[key]);
      if (!hasCode(code)) continue;
      const rel = `${dir}/${safeFileName(name)}_${suffix}.sql`;
      w.write(rel, code.endsWith('\n') ? code : code + '\n');
      written.push(rel);
      files++;
    }
    if (!written.length) notes.push(`db package ${name} has no spec or body`);
    index.push({ id, name, files: written });
  }
  w.writeJson('db_packages/index.json', index);
  return { count: index.length, files, notes };
}

function ruleCode(it: Node, classId: number): string | null {
  if (classId === 1 || classId === 14 || classId === 15) return text(it.SQL_TEXT);
  if (classId === 5) {
    const p = list(child(it.RULE_CLASS_PARAM_VALS, 'T_RULE_CLASS_PARAM_VAL')).find((x) => text(x.RULE_CLASS_PARAM_ID) === '21');
    return p ? text(p.VALUE_CLOB) : null;
  }
  if (classId === 6) {
    const call = list(child(it.RULE_HTTPCALLS, 'T_RULE_HTTPCALL'))[0];
    return call ? text(call.DATA_SQL) : null;
  }
  return null;
}

function ruleMetadata(it: Node, classId: number): unknown {
  const m = clean(it) as Node;
  if (classId === 1 || classId === 14 || classId === 15) delete m.SQL_TEXT;
  if (classId === 5) for (const p of list(child(m.RULE_CLASS_PARAM_VALS, 'T_RULE_CLASS_PARAM_VAL'))) delete p.VALUE_CLOB;
  if (classId === 6) for (const c of list(child(m.RULE_HTTPCALLS, 'T_RULE_HTTPCALL'))) delete c.DATA_SQL;
  return m;
}

function writeRules(doc: Node, w: CategoryWriter): TypeResult {
  const index: unknown[] = [];
  let files = 0;
  for (const it of items(doc, 'RULES', 'RULES_ITEM')) {
    const id = text(it.RULE_ID);
    if (!id) continue;
    const classId = Number.parseInt(text(it.RULE_CLASS_ID), 10);
    const dir = `rules/${safeFileName(id)}`;
    const code = Number.isNaN(classId) ? null : ruleCode(it, classId);
    let sqlFile: string | null = null;
    if (code !== null && hasCode(code)) {
      sqlFile = `${dir}/${safeFileName(id)}_SQL.sql`;
      w.write(sqlFile, code.endsWith('\n') ? code : code + '\n');
      files++;
    }
    const metaFile = `${dir}/${safeFileName(id)}_metadata.json`;
    w.writeJson(metaFile, ruleMetadata(it, classId));
    files++;
    index.push({
      id,
      name: text(it.RULE),
      class_id: Number.isNaN(classId) ? null : classId,
      class: Number.isNaN(classId) ? 'Unknown' : (RULE_CLASSES[classId] ?? `Unknown (${classId})`),
      trigger: text(it.RULE_TYPE) || null,
      enabled: text(it.IS_ENABLED) === '1',
      trackor_types: list(child(it, 'TRACKOR_TYPE_IDNUMS')).flatMap((n) => {
        const v = n.VARCHAR2;
        return Array.isArray(v) ? v.map(text) : v != null ? [text(v)] : [];
      }),
      packages: list(child(it.COMPONENT_PACKAGES, 'T_BPL_COMP_PKG')).map((p) => text(p.NAME)).filter(hasCode),
      sql_file: sqlFile,
      metadata_file: metaFile,
    });
  }
  w.writeJson('rules/index.json', index);
  return { count: index.length, files, notes: [] };
}

function writeReports(doc: Node, w: CategoryWriter): TypeResult {
  const index: unknown[] = [];
  let files = 0;
  for (const it of items(doc, 'REPORTS', 'REPORTS_ITEM')) {
    const id = text(it.REPORT_FILE_ID);
    if (!id) continue;
    const format = Number.parseInt(text(it.DEFAULT_REPORT_FORMAT), 10);
    const sqlNodes: Array<{ node: Node; block?: string }> = EXCEL_FORMATS.has(format)
      ? list(child(it.REPORT_WORKSHEETS, 'T_REPORT_WORKSHEET')).flatMap((ws) =>
          list(child(ws.REPORT_PATTERN_BLOCKS, 'T_REPORT_PATTERN_BLOCK')).flatMap((b) =>
            list(child(b.REPORT_SQLS, 'T_REPORT_SQL')).map((node) => ({ node, block: text(b.PATTERN_BLOCK_NAME) })),
          ),
        )
      : list(child(it.REPORT_SQLS, 'T_REPORT_SQL')).map((node) => ({ node }));

    const sqls = sqlNodes
      .filter(({ node }) => text(node.REPORT_SQL_ID))
      .map(({ node, block }) => ({
        id: text(node.REPORT_SQL_ID),
        name: block || text(node.SQL_NAME) || 'SQL',
        order: Number.parseInt(text(node.ORDER_NUMBER) || '0', 10) || 0,
        code: text(node.SQL_TEXT),
      }))
      .sort((a, b) => a.order - b.order);

    const entries = sqls.map((s) => {
      const file = `reports/${safeFileName(id)}/${safeFileName(s.id)}.sql`;
      w.write(file, s.code.endsWith('\n') || s.code === '' ? s.code : s.code + '\n');
      files++;
      return { id: s.id, name: s.name, order: s.order, file };
    });
    index.push({
      id,
      name: text(it.REPORT_NAME),
      group: text(it.REPORT_GROUP).trim() || null,
      format: Number.isNaN(format) ? null : (REPORT_FORMATS[format] ?? `Unknown (${format})`),
      sqls: entries,
    });
  }
  w.writeJson('reports/index.json', index);
  return { count: index.length, files, notes: [] };
}

function writeMenuApps(doc: Node, w: CategoryWriter): TypeResult {
  const index: unknown[] = [];
  let files = 0;
  for (const it of items(doc, 'MENU', 'MENU_ITEM')) {
    const appId = text(it.APPLICATION_ID);
    if (!appId) continue;
    const widgets: unknown[] = [];
    for (const xref of list(child(it.MENU_XREFS, 'T_MENU_XREF'))) {
      for (const mi of list(child(xref.MENU_ITEMS, 'T_MENU_ITEM'))) {
        if (text(mi.MENU_ITEMS_TYPE_ID) !== '8') continue;
        const menuItemId = text(mi.MENU_ITEM_ID);
        const widget = (mi.WIDGET ?? mi.EXTERNAL_WIDGET) as Node | undefined;
        if (!menuItemId || !widget || typeof widget !== 'object') continue;
        const base = `menu_apps/${safeFileName(appId)}/${safeFileName(menuItemId)}`;
        const out: string[] = [];
        const html = text(widget.WIDGET_CODE);
        if (hasCode(html)) {
          w.write(`${base}-html.html`, html);
          out.push(`${base}-html.html`);
          files++;
        }
        list(child(widget.WIDGET_PARAMS, 'T_WIDGET_PARAM')).forEach((p, i) => {
          const f = `${base}-param-${i}.sql`;
          w.write(f, text(p.SQL_TEXT));
          out.push(f);
          files++;
        });
        widgets.push({
          menu_item_id: menuItemId,
          label: text(list(child(mi.LABELS, 'T_LABEL'))[0]?.LABEL_TEXT) || null,
          params: list(child(widget.WIDGET_PARAMS, 'T_WIDGET_PARAM')).map((p) => text(p.NAME)),
          files: out,
        });
      }
    }
    index.push({ id: appId, name: text(it.NAME), widgets });
  }
  w.writeJson('menu_apps/index.json', index);
  return { count: index.length, files, notes: [] };
}

const WRITERS: Record<ComponentType, (doc: Node, w: CategoryWriter) => TypeResult> = {
  db_packages: writeDbPackages,
  rules: writeRules,
  reports: writeReports,
  menu_apps: writeMenuApps,
};

// ---------------------------------------------------------------- category sync

export async function syncComponents(client: OvClient, w: CategoryWriter): Promise<CategoryManifest> {
  const counts: Record<string, number> = {};
  const notes: string[] = [];
  let unavailable = 0;
  // One export at a time: each is a full server-side export job.
  for (const type of COMPONENT_TYPES) {
    const { componentType, filename } = EXPORTS[type];
    let xml: string;
    try {
      xml = await client.postJsonForText(
        '/api/v3/components/exports/run',
        { filename, components: [{ component_type: componentType, export_all: true }] },
        EXPORT_TIMEOUT_MS,
      );
    } catch (e) {
      if (e instanceof OvHttpError && e.status === 401) throw e;
      if (e instanceof OvHttpError && (e.status === 403 || e.status === 404)) {
        unavailable++;
        notes.push(`${type}: ${e.message}`);
        continue;
      }
      throw e;
    }
    let result: TypeResult;
    try {
      result = WRITERS[type](parseExport(xml), w);
    } catch (e) {
      throw new Error(`${type}: could not read the export (${(e as Error).message})`);
    }
    counts[type] = result.count;
    counts[`${type}_files`] = result.files;
    notes.push(...result.notes.slice(0, 10));
  }
  const now = new Date().toISOString();
  if (unavailable === COMPONENT_TYPES.length) return { status: 'unsupported', synced_at: now, counts, notes };
  return { status: unavailable ? 'partial' : 'ok', synced_at: now, counts, ...(notes.length ? { notes } : {}) };
}
