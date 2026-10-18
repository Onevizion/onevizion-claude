// Synthetic export XML, shaped like real component exports (see onevizion-ide's mappers).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CategoryWriter } from '../src/cache.ts';
import { list, parseExport, syncComponents, text } from '../src/components.ts';
import { OvClient } from '../src/http.ts';

const WRAP = (inner: string) =>
  `<COMPONENTS author="u" description="" name="x.xml" site="https&#x3a;&#x2f;&#x2f;demo.onevizion.test" ts="">${inner}</COMPONENTS>`;

const DB_PACKAGES = WRAP(`<DB_PACKAGES>
 <DB_PACKAGES_ITEM><DB_PACKAGE_ID>301</DB_PACKAGE_ID><PKG_NAME>MONITORING</PKG_NAME>
  <DB_PACKAGE_SPEC>CREATE OR REPLACE PACKAGE MONITORING AS
  procedure handle_event(p_msg clob);
END MONITORING;</DB_PACKAGE_SPEC>
  <DB_PACKAGE_BODY><![CDATA[CREATE OR REPLACE PACKAGE BODY MONITORING AS
  procedure handle_event(p_msg clob) is begin if 1 < 2 then null; end if; end;
END MONITORING;]]></DB_PACKAGE_BODY>
 </DB_PACKAGES_ITEM>
</DB_PACKAGES>`);

const RULES = WRAP(`<RULES>
 <RULES_ITEM>
  <IS_ENABLED>1</IS_ENABLED><RULE>Set Priority</RULE><RULE_CLASS_ID>1</RULE_CLASS_ID><RULE_ID>1001</RULE_ID>
  <RULE_TYPE>After Configured Field Update</RULE_TYPE>
  <SQL_TEXT>begin
  pkg_priority.recalc(:pk, &apos;x&apos;);
end;</SQL_TEXT>
  <RULE_CLASS_PARAM_VALS/><RULE_HTTPCALLS/>
  <COMPONENT_PACKAGES><T_BPL_COMP_PKG><NAME>Priority Automation</NAME></T_BPL_COMP_PKG><T_BPL_COMP_PKG><NAME>Core</NAME></T_BPL_COMP_PKG></COMPONENT_PACKAGES>
  <TRACKOR_TYPE_IDNUMS><VARCHAR2>Issue</VARCHAR2></TRACKOR_TYPE_IDNUMS>
 </RULES_ITEM>
 <RULES_ITEM>
  <RULE>Copy Efile</RULE><RULE_CLASS_ID>5</RULE_CLASS_ID><RULE_ID>1002</RULE_ID>
  <RULE_CLASS_PARAM_VALS>
   <T_RULE_CLASS_PARAM_VAL><RULE_CLASS_PARAM_ID>19</RULE_CLASS_PARAM_ID><VALUE>1</VALUE><VALUE_CLOB>not this</VALUE_CLOB></T_RULE_CLASS_PARAM_VAL>
   <T_RULE_CLASS_PARAM_VAL><RULE_CLASS_PARAM_ID>21</RULE_CLASS_PARAM_ID><VALUE_CLOB>select :xitor_id from dual</VALUE_CLOB></T_RULE_CLASS_PARAM_VAL>
  </RULE_CLASS_PARAM_VALS>
  <RULE_HTTPCALLS/><COMPONENT_PACKAGES/>
 </RULES_ITEM>
 <RULES_ITEM>
  <RULE>HTTP With Data</RULE><RULE_CLASS_ID>6</RULE_CLASS_ID><RULE_ID>1003</RULE_ID>
  <RULE_HTTPCALLS><T_RULE_HTTPCALL><AUTH_TYPE>1</AUTH_TYPE><DATA_SQL>select 1 from dual</DATA_SQL></T_RULE_HTTPCALL></RULE_HTTPCALLS>
 </RULES_ITEM>
 <RULES_ITEM>
  <RULE>HTTP Without Call</RULE><RULE_CLASS_ID>6</RULE_CLASS_ID><RULE_ID>1004</RULE_ID><RULE_HTTPCALLS/>
 </RULES_ITEM>
 <RULES_ITEM><RULE>Geocode</RULE><RULE_CLASS_ID>2</RULE_CLASS_ID><RULE_ID>1005</RULE_ID></RULES_ITEM>
</RULES>`);

const REPORTS = WRAP(`<REPORTS>
 <REPORTS_ITEM><REPORT_FILE_ID>201</REPORT_FILE_ID><REPORT_NAME>CSV One</REPORT_NAME><REPORT_GROUP>Ops</REPORT_GROUP>
  <DEFAULT_REPORT_FORMAT>5</DEFAULT_REPORT_FORMAT>
  <REPORT_SQLS>
   <T_REPORT_SQL><REPORT_SQL_ID>12</REPORT_SQL_ID><ORDER_NUMBER>2</ORDER_NUMBER><SQL_NAME>Second</SQL_NAME><SQL_TEXT>select 2 from dual</SQL_TEXT></T_REPORT_SQL>
   <T_REPORT_SQL><REPORT_SQL_ID>11</REPORT_SQL_ID><ORDER_NUMBER>1</ORDER_NUMBER><SQL_NAME>First</SQL_NAME><SQL_TEXT>select 1 from dual</SQL_TEXT></T_REPORT_SQL>
  </REPORT_SQLS>
 </REPORTS_ITEM>
 <REPORTS_ITEM><REPORT_FILE_ID>202</REPORT_FILE_ID><REPORT_NAME>Excel Shot</REPORT_NAME><REPORT_GROUP> </REPORT_GROUP>
  <DEFAULT_REPORT_FORMAT>9</DEFAULT_REPORT_FORMAT>
  <REPORT_WORKSHEETS><T_REPORT_WORKSHEET><REPORT_PATTERN_BLOCKS><T_REPORT_PATTERN_BLOCK><PATTERN_BLOCK_NAME>Main</PATTERN_BLOCK_NAME>
   <REPORT_SQLS><T_REPORT_SQL><REPORT_SQL_ID>21</REPORT_SQL_ID><SQL_TEXT>select x from t where a &gt; 1</SQL_TEXT></T_REPORT_SQL></REPORT_SQLS>
  </T_REPORT_PATTERN_BLOCK></REPORT_PATTERN_BLOCKS></T_REPORT_WORKSHEET></REPORT_WORKSHEETS>
 </REPORTS_ITEM>
</REPORTS>`);

const MENU = WRAP(`<MENU>
 <MENU_ITEM><APPLICATION_ID>501</APPLICATION_ID><NAME>Accountant</NAME>
  <MENU_XREFS><T_MENU_XREF><MENU_ITEMS>
   <T_MENU_ITEM><MENU_ITEMS_TYPE_ID>8</MENU_ITEMS_TYPE_ID><MENU_ITEM_ID>9001</MENU_ITEM_ID>
    <LABELS><T_LABEL><LABEL_TEXT>Dashboard</LABEL_TEXT></T_LABEL><T_LABEL><LABEL_TEXT>Tableau</LABEL_TEXT></T_LABEL></LABELS>
    <WIDGET><WIDGET_CODE>&lt;html&gt;&lt;body&gt;{$dataParam}&lt;/body&gt;&lt;/html&gt;</WIDGET_CODE>
     <WIDGET_PARAMS><T_WIDGET_PARAM><NAME>dataParam</NAME><SQL_TEXT>select 112 from dual</SQL_TEXT></T_WIDGET_PARAM></WIDGET_PARAMS></WIDGET>
   </T_MENU_ITEM>
   <T_MENU_ITEM><MENU_ITEMS_TYPE_ID>8</MENU_ITEMS_TYPE_ID><MENU_ITEM_ID>9002</MENU_ITEM_ID>
    <EXTERNAL_WIDGET><WIDGET_CODE>&lt;p&gt;old tag&lt;/p&gt;</WIDGET_CODE><WIDGET_PARAMS/></EXTERNAL_WIDGET>
   </T_MENU_ITEM>
   <T_MENU_ITEM><MENU_ITEMS_TYPE_ID>2</MENU_ITEMS_TYPE_ID><MENU_ITEM_ID>9003</MENU_ITEM_ID></T_MENU_ITEM>
  </MENU_ITEMS></T_MENU_XREF></MENU_XREFS>
 </MENU_ITEM>
</MENU>`);

const BY_TYPE: Record<string, string> = { DB_PACKAGE: DB_PACKAGES, RULE: RULES, REPORT: REPORTS, APPLICATION: MENU };

function fakeClient(overrides: Record<string, number> = {}, seen: unknown[] = []): OvClient {
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ method: init?.method, body });
    const type = body.components[0].component_type as string;
    if (overrides[type]) return new Response('', { status: overrides[type] });
    return new Response(BY_TYPE[type], { status: 200 });
  }) as typeof fetch;
  return new OvClient({ url: 'https://demo.onevizion.test', token: 'a:b', fetchImpl });
}

async function run(overrides: Record<string, number> = {}, seen: unknown[] = []) {
  const host = mkdtempSync(join(tmpdir(), 'ov-comp-'));
  const w = new CategoryWriter(host, 'components');
  const m = await syncComponents(fakeClient(overrides, seen), w);
  w.commit();
  const root = join(host, 'components');
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
  return { m, root, read, json: (rel: string) => JSON.parse(read(rel)) };
}

test('export requests match onevizion-ide', async () => {
  const seen: Array<{ method: string; body: unknown }> = [];
  await run({}, seen);
  assert.deepEqual(seen[0], {
    method: 'POST',
    body: { filename: 'db_packages.xml', components: [{ component_type: 'DB_PACKAGE', export_all: true }] },
  });
  assert.deepEqual(
    seen.map((s) => (s.body as { filename: string }).filename),
    ['db_packages.xml', 'rules.xml', 'reports.xml', 'menu_applications.xml'],
  );
});

test('db packages: spec and body by name, CDATA body kept intact', async () => {
  const { m, read, json } = await run();
  assert.match(read('db_packages/MONITORING/MONITORING_SPEC.sql'), /^CREATE OR REPLACE PACKAGE MONITORING AS/);
  assert.match(read('db_packages/MONITORING/MONITORING_BODY.sql'), /if 1 < 2 then/);
  assert.deepEqual(json('db_packages/index.json'), [
    { id: '301', name: 'MONITORING', files: ['db_packages/MONITORING/MONITORING_SPEC.sql', 'db_packages/MONITORING/MONITORING_BODY.sql'] },
  ]);
  assert.equal(m.counts.db_packages, 1);
});

test('rules: code per class, metadata without code, every rule listed', async () => {
  const { read, json, root } = await run();
  assert.equal(read('rules/1001/1001_SQL.sql'), "begin\n  pkg_priority.recalc(:pk, 'x');\nend;\n");
  assert.equal(read('rules/1002/1002_SQL.sql'), 'select :xitor_id from dual\n');
  assert.equal(read('rules/1003/1003_SQL.sql'), 'select 1 from dual\n');
  assert.ok(!existsSync(join(root, 'rules/1004/1004_SQL.sql')));
  assert.ok(!existsSync(join(root, 'rules/1005/1005_SQL.sql')));

  const meta = json('rules/1001/1001_metadata.json');
  assert.equal(meta.SQL_TEXT, undefined);
  assert.equal(meta.RULE, 'Set Priority');
  assert.ok(!JSON.stringify(meta).includes('"#text"'));
  const m5 = json('rules/1002/1002_metadata.json');
  assert.ok(!JSON.stringify(m5).includes('VALUE_CLOB'));

  const index = json('rules/index.json');
  assert.equal(index.length, 5);
  assert.deepEqual(index[0], {
    id: '1001',
    name: 'Set Priority',
    class_id: 1,
    class: 'PL/SQL',
    trigger: 'After Configured Field Update',
    enabled: true,
    trackor_types: ['Issue'],
    packages: ['Priority Automation', 'Core'],
    sql_file: 'rules/1001/1001_SQL.sql',
    metadata_file: 'rules/1001/1001_metadata.json',
  });
  assert.equal(index[3].sql_file, null);
  assert.equal(index[4].class, 'Geocoding');
});

test('reports: simple sorted by order, Excel via pattern blocks, blank group is null', async () => {
  const { json, read } = await run();
  const [csv, excel] = json('reports/index.json');
  assert.deepEqual(
    csv.sqls.map((s: { id: string; name: string }) => [s.id, s.name]),
    [['11', 'First'], ['12', 'Second']],
  );
  assert.equal(csv.format, 'Csv');
  assert.equal(excel.format, 'Excel Screenshot');
  assert.equal(excel.group, null);
  assert.equal(excel.sqls[0].name, 'Main');
  assert.equal(read('reports/202/21.sql'), 'select x from t where a > 1\n');
});

test('menu apps: widgets under WIDGET or EXTERNAL_WIDGET, non-widgets skipped', async () => {
  const { json, read } = await run();
  const [app] = json('menu_apps/index.json');
  assert.equal(app.name, 'Accountant');
  assert.equal(app.widgets.length, 2);
  assert.equal(app.widgets[0].label, 'Dashboard');
  assert.deepEqual(app.widgets[0].params, ['dataParam']);
  assert.equal(read('menu_apps/501/9001-html.html'), '<html><body>{$dataParam}</body></html>');
  assert.equal(read('menu_apps/501/9001-param-0.sql'), 'select 112 from dual');
  assert.equal(read('menu_apps/501/9002-html.html'), '<p>old tag</p>');
});

test('a type the token may not export is skipped and noted; all skipped is unsupported', async () => {
  const partial = await run({ REPORT: 403 });
  assert.equal(partial.m.status, 'partial');
  assert.match(partial.m.notes!.join('\n'), /reports: .*403/);
  assert.equal(partial.m.counts.rules, 5);

  const none = await run({ DB_PACKAGE: 403, RULE: 403, REPORT: 403, APPLICATION: 404 });
  assert.equal(none.m.status, 'unsupported');
});

test('empty roots give empty indexes', async () => {
  const empty = parseExport(WRAP('<RULES/>'));
  assert.deepEqual(list((empty.COMPONENTS as Record<string, unknown>).RULES), []);
});

test('text() reads plain, CDATA and attribute-carrying values', () => {
  assert.equal(text('x'), 'x');
  assert.equal(text({ __cdata: 'a<b' }), 'a<b');
  assert.equal(text({ '#text': 'v', '@_k': '1' }), 'v');
  assert.equal(text(undefined), '');
});
