# onevizion-claude — Plan

A Claude Code plugin that gives Claude what the **OneVizion IDE** VS Code extension
([IKAMTeam/onevizion-ide](https://github.com/IKAMTeam/onevizion-ide)) gives Copilot: a local,
searchable copy of a OneVizion instance's DDL, Trackor schema, and API spec, plus the
OneVizion coding guides. With these, Claude can write correct PL/SQL, Rules, API clients, and widgets for
that instance.

Status: **planning, decisions settled 2026-10-17** (see [Decisions](#decisions)). Next: Phase 0 scaffold.

---

## 1. What we are porting

### 1.1 The VS Code extension (onevizion-ide @ `b84670b`, 2026-07-03)

**Auth.** A host is `{url, token}`. The token is `publicKey:secretKey` and is sent as the raw value
`Authorization: Bearer <access:secret>`. Hosts are stored in VS Code SecretStorage. There are no settings.

**Read endpoints.** These five calls produce the "artifacts for the AI":

| # | Call | Output in `ovmemfs:` |
|---|---|---|
| 1 | `GET /api/v3/schema/db/{tables\|types\|views\|package_specs\|package_bodies}` → ZIP of `*.sql` | `/ddl/<category>/<name>.sql` |
| 2 | `GET /api/v3/schema/trackor_types` → JSON array | `/scheme/trackor_types.json` |
| 3 | `GET /api/v3/schema/fields?trackor_types=A&trackor_types=B…` (10 types per call, 4 calls in parallel, a failed batch is retried one type at a time) | `/scheme/fields/<TrackorType>.json` |
| 4 | `GET /api/docs/openapi/v3` → OpenAPI 3.1 JSON | split into `/apidefinition/info.json` (path index), `paths/<path with / → _>.json`, `components/schemas/<Name>.json`, `components/{parameters,responses,securitySchemes}.json` |
| 5 | `POST /api/v3/components/exports/run` `{"filename":"rules.xml","components":[{"component_type":"RULE","export_all":true}]}` → XML | Rules / Reports / DB Packages / Menu Apps. The SQL "blocks" are extracted into `/rules/<id>/<id>_SQL.sql`, `/db_packages/<id>/<id>_SPEC.sql`, and so on, plus `/rules/<id>/<id>_metadata.json` |

**Write and execute endpoints:**

| # | Call | Use |
|---|---|---|
| 6 | `POST /api/v3/components/imports/run?is_dry_run=false&is_import_all=true` (multipart XML) | Submits an edited Rule, Report, DB Package, or Menu App |
| 7 | `POST /api/v3/sql/test?rows_count=N` (text/plain SQL) | Runs a SQL block and returns rows or an error |

**AI integration.** There is none beyond files. `ovmemfs:` is an in-memory FS mounted as a workspace
folder so Copilot can read it. Seven Markdown guides are copied to `ovmemfs:/.github/`:

- `copilot-instructions.md` (router)
- `GUIDE_DATABASE.md` (1,106 lines, the PL/SQL bible)
- `GUIDE_API_CLIENT.md`
- `GUIDE_API_PITFALLS.md`
- `GUIDE_WIDGET.md`
- `GUIDE_SPA_WEB_APP.md`
- `GUIDE_JAVASCRIPT.md`

The extension has no chat participant, no LM tools, and no MCP.

**Refresh.** Every refresh reloads everything. Data is loaded into `/.x_loading_<token>` and then
renamed into place. A host switch clears all data.

### 1.2 The example download (`~/GitHub/Onevizion/OneVizion DDL`, OneTeam, 2026-10-06)

The export has 1,978 files, about 5.2 MB, which is roughly 1.5M tokens. It never fits in context
whole, so navigation must work through search and lookup.

| Folder | Files | Varies by… |
|---|---|---|
| `ddl/` | 1,607 `.sql` | **platform release** (system objects only; no tenant packages) |
| `apidefinition/` | 198 `.json` | **platform release** |
| `scheme/` | 167 `.json` | **tenant** (trackor types, fields, dropdowns, descriptions) |
| `.github/` | 7 `.md` | nothing (identical to the extension's `resources/copilot-instructions-runtime/`) |

Problems the port should fix:

1. **All JSON is minified onto one line.** A grep in `scheme/fields/Accounts.json` (192 KB) returns
   the whole file. The plugin should pretty-print the JSON *and* provide structured lookup tools.
2. **There is no manifest.** Nothing records which instance the data came from, when it was fetched,
   or which platform build it reflects.
3. **The guides have broken references:**
   - `components/parameters.json` is missing.
   - `{trackorType}` should be `{trackor_type}`.
   - `schemas/Trackor.json` does not exist.
   - `rules/…` is only present after a rule is opened.
   - The guides use illustrative `fields/PAYMENT.json` names.
4. **The guides mislabel `ddl/` and `apidefinition/` as host-specific.** They vary per release, not per tenant.
5. **The `$ref`s in `paths/*.json` point to `#/components/schemas/<Name With Spaces>`.** The AI has to
   map them to files by hand, so the tool should inline them.
6. **Large always-read files.** `util_spec.sql` (58 KB) and `util.sql` (121 KB) are large, and
   several field files exceed 50 KB.

---

## 2. Target design

### 2.1 Shape

This repo is both a **plugin marketplace** and the **plugin**:

```
onevizion-claude/
├── .claude-plugin/marketplace.json        # marketplace "onevizion", lists ./plugins/onevizion
├── plugins/onevizion/
│   ├── .claude-plugin/plugin.json         # name, version, userConfig (host URL + sensitive token)
│   ├── .mcp.json                          # stdio server: node ${CLAUDE_PLUGIN_ROOT}/server/dist/index.js
│   ├── server/                            # TypeScript MCP server (src/, tests/, dist/ committed, esbuild single file)
│   ├── skills/
│   │   ├── onevizion-plsql/               # from GUIDE_DATABASE + router (database track)
│   │   ├── onevizion-api-client/          # from GUIDE_API_CLIENT + GUIDE_API_PITFALLS
│   │   ├── onevizion-web/                 # from GUIDE_WIDGET + GUIDE_SPA_WEB_APP + GUIDE_JAVASCRIPT
│   │   ├── connect/                       # /onevizion:connect  (user-invocable)
│   │   ├── sync/                          # /onevizion:sync
│   │   └── status/                        # /onevizion:status
│   ├── agents/onevizion-researcher.md     # schema/API lookups in an isolated context
│   └── hooks/hooks.json                   # SessionStart: inject instance + sync age; nudge if stale
├── scripts/import-guides.mjs              # pulls guides from onevizion-ide, rewrites ovmemfs:/ paths
└── PLAN.md / README.md / CLAUDE.md
```

Users install it with `/plugin marketplace add <org>/onevizion-claude` and then `/plugin install onevizion@onevizion`.

### 2.2 Where the data lives (D2)

**Decided: a project-local cache.** `.onevizion/` sits in the user's working repo, is gitignored,
and is written by the MCP server:

```
.onevizion/
├── instance.json            # committed: {"url":"https://oneteam.onevizion.com"} (never a token)
└── cache/<host>/
    ├── manifest.json        # host, synced_at, platform build hints, per-category counts/status, plugin version
    ├── ddl/{tables,views,types,package_specs,package_bodies}/*.sql
    ├── scheme/trackor_types.json             # pretty-printed
    ├── scheme/fields/<TrackorType>.json      # pretty-printed
    ├── apidefinition/{info.json,paths/,components/}
    └── components/{rules,reports,db_packages,menu_apps}/<id>/…   # phase 2
```

Why the cache is project-local:

- Claude's built-in Read, Grep, and Glob work on it with no extra permission prompts.
- The user sees the files in their editor.
- Each repo is pinned to its instance.

The cost is about 5 MB per project. The alternative is a shared per-user cache in
`${CLAUDE_PLUGIN_DATA}` keyed by host, which survives plugin updates. It avoids duplication, but
reading it needs `additionalDirectories` or MCP-only access.

### 2.3 Credentials (D3)

- `plugin.json` `userConfig` holds `default_url` (string) and `api_token` (`sensitive: true`, stored
  in the OS credential store). The token is passed to the server as
  `env: {"OV_TOKEN": "${user_config.api_token}"}`.
- A per-repo `.onevizion/instance.json` selects the URL.
- `userConfig` holds **one** token per user, but OneVizion developers work across dev, UAT, and prod
  tenants. To cover that, the server also resolves tokens from:
  1. env `OV_TOKEN_<HOST_SLUG>`
  2. `~/.config/onevizion/hosts.json` (mode 0600, written by `/onevizion:connect` from a local
     prompt, never typed into chat)
  3. the userConfig default
- **Claude never sees the token.** The server never echoes it, and tool errors redact it.

### 2.4 MCP server (Node/TypeScript, D4)

Porting the extension's TS API services means we reuse the endpoint and parsing knowledge:
`fflate` for the ZIPs, `fast-xml-parser` for the component XML, and the batching and retry logic.
The server is bundled to one committed `dist/index.js`, so installs do no `npm install`. It needs
Node ≥ 18 on PATH; the SessionStart hook checks for this and gives a clear message if it is missing.

| Tool | Phase | Purpose |
|---|---|---|
| `ov_status` | 1 | Instance, last sync, counts, stale/unsupported categories, auth state |
| `ov_sync` `{categories?}` | 1 | Downloads to `…/.loading-<n>` and then swaps it in atomically; writes `manifest.json`; returns a short receipt |
| `ov_search` `{query, scope?}` | 1 | One search over object names, field names and labels, and API paths and summaries. It returns ranked hits with paths, not bodies. `alwaysLoad: true` |
| `ov_trackor_type` `{name}` | 1 | Type + relations + **compact** field table: name, label, type, required, object_reference_id. Dropdown lists are truncated |
| `ov_field` `{trackor_type, field}` | 1 | Full field detail (all dropdown values, references, description) |
| `ov_db_object` `{name}` | 1 | Finds DDL by object name across categories and handles the naming quirks (`_spec`, `_body`, views named `*_spec`) |
| `ov_api_endpoint` `{path?, method?, query?}` | 1 | Endpoint spec with `$ref` schemas **inlined**; shared error responses collapsed |
| `ov_components_list` `{type, filter?}` | 2 | Lists Rules, Reports, DB Packages, and Menu Apps (id, name, class/trigger) |
| `ov_component_get` `{type, id}` | 2 | Writes the SQL blocks and rule metadata to `cache/…/components/…` and returns the paths |
| `ov_sql_test` `{sql, rows?}` | 3 | `POST /sql/test`; read-only intent, row cap |
| `ov_component_submit` `{type, id}` | 3 | Builds import XML from edited files. It runs with **`is_dry_run=true` first**, shows the diff and messages, and needs explicit user confirmation before the real import |
| `ov_trackors_read` `{trackor_type, fields, filters?, saved_filter?, search?, sort?, page?, per_page?, html?, max_chars_per_field?}` | 3a ✅ | Live record read. A filter is required (`search` takes conditions such as date ranges, v0.5.0); HTML values become plain text; results over 60K chars spill to `cache/<host>/reads/` |
| `ov_trackors_update` `{trackor_type, trackor_ids, fields, expect_after?, confirm_code?}` | 3a ✅ | Guarded: same values on up to 200 records. The code is bound to host + type + ids + fields + the records' current values. Writes one at a time, reads each back (including fields a rule should set, `expect_after`), stops at the first surprise |
| `ov_trackors_create` `{trackor_type, fields, parents?, duplicate_search?, expect_after?, confirm_code?}` | 3a ✅ | Guarded: one record per call. The preview resolves each parent by exact key, checks the field names and runs `duplicate_search`; its code works once. Reads the record and its parents back. An unclear answer is reported as unknown, with any new match from `duplicate_search`, never as a failure |
| `ov_chat_read` `{trackor_id? \| chat_id?, per_page?, before_cursor?, filter_text?}` | 3a ✅ | A trackor's chat, newest first, cursor paging |
| `ov_chat_post` `{trackor_id? \| chat_id?, text, confirm_code?}` | 3a ✅ | Guarded: the call without `confirm_code` only previews and returns a code bound to host + chat + text; the post needs that code after user approval, then reads back |

Tool results over 50K characters spill to disk, so tools return compact summaries and point at files
for the rest.

### 2.5 Skills (the guides)

- `scripts/import-guides.mjs` copies the seven guides from the onevizion-ide repo (pinned commit)
  and splits them into three model-invoked skills:
  - **onevizion-plsql** gets the database track: Absolute Rules, field-names-≠-columns,
    object_reference_id grammar, anti-patterns, rule bind-variable table, package structure.
  - **onevizion-api-client** gets API_CLIENT + PITFALLS.
  - **onevizion-web** gets WIDGET + SPA + JAVASCRIPT.
- The script also rewrites the guides for Claude:
  - `ovmemfs:/X` becomes `.onevizion/cache/<host>/X`, or a tool call where one fits better
    (e.g. "read info.json first" becomes "use `ov_api_endpoint`/`ov_search`").
  - The broken references in §1.2 are fixed.
  - The "host-specific" labels are corrected.
- Each `SKILL.md` stays under 500 lines, and the long reference sections become supporting files
  that load on demand.
- Upstream fixes go back to onevizion-ide, so both products share one source of truth (D5).

### 2.6 Commands, agent, hook

- **`/onevizion:connect`**: picks or creates `.onevizion/instance.json`, checks auth with
  `ov_status`, adds `.onevizion/cache/` to `.gitignore`, and offers a sync.
- **`/onevizion:sync`**: syncs all or chosen categories. **`/onevizion:status`**: shows state.
- **`onevizion-researcher` agent**: answers questions like "which field holds X / what does
  `util.GetValNumByID` take / which endpoint updates a trackor". It works in its own context and
  returns concise, cited answers, so the main thread doesn't fill up with 50 KB field files.
- **SessionStart hook**: if `.onevizion/instance.json` exists, it injects one or two lines: the
  instance, sync age, and "run `/onevizion:sync`" if the data is more than N days old or missing.
  It also runs the Node check.

### 2.7 Surfaces

| Surface | v1 support |
|---|---|
| Claude Code CLI, Desktop **Code** tab (local/SSH) | ✅ full |
| VS Code / JetBrains with Claude Code extension | ✅ (same plugin system) |
| claude.ai chat / Cowork | ❌ for data. They run no local stdio MCP and don't prompt for `userConfig`. The skills alone could be shipped there later. Full support needs a **hosted HTTPS MCP**, ideally served by the OneVizion platform itself (a product conversation, phase 4+) |

---

## 3. Phases

### Phase 0: Scaffold
- [x] Settle the open decisions (2026-10-17).
- [ ] Create the GitHub repo (an org owner creates it, then grants devops admin).
- [x] Add the marketplace + plugin skeleton, `plugin.json` with `userConfig`, and an MCP server
      that answers `ov_status`, with the D3 token resolution and redaction built in (16 unit tests).
- [x] `claude plugin validate` passes for both the marketplace and the plugin.
      `claude --plugin-dir ./plugins/onevizion mcp list` shows the server connected (2026-10-17).
- [ ] Install through `/plugin marketplace add` and confirm the interactive `userConfig` prompt
      and keychain storage. Then call `ov_status` with `check_auth: true` against OneTeam.

### Phase 1: Read-only MVP (DDL, scheme, API)
- [x] `/onevizion:connect`, `/onevizion:sync`, and `/onevizion:status` skills, plus the
      `ov_connect` and `ov_sync` tools (v0.2.0, 2026-10-17). Connect was pulled forward from the
      skills item below. In v0.3.0 the token is collected by `ov_set_token`. It opens a one-time page on
      127.0.0.1 in the user's browser that verifies the token and saves it to
      `~/.config/onevizion/hosts.json` (mode 600). The page binds to loopback only, uses a secret
      path, checks Host and Origin, and sets a strict CSP. `set-token.mjs` remains as the
      terminal fallback for SSH or headless sessions.
- [x] Port the HTTP client (Bearer `access:secret`, 401 handling, timeout) and endpoints #1–#4.
- [x] Cache writer: per-category atomic swap, pretty-printed JSON, `manifest.json`, and a
      `.gitignore` guard (the repo `.gitignore` entry plus a self-ignoring `.onevizion/cache/.gitignore`).
- [ ] Live sync against OneTeam and compare the counts with the 2026-10-06 export (1,607 DDL files,
      166 types, 116 path files).
- [ ] SessionStart hook (instance + cache age + Node check).
- [ ] Lookup tools: `ov_search`, `ov_trackor_type`, `ov_field`, `ov_db_object`, `ov_api_endpoint`.
- [ ] Import and adapt the guides into the three skills.
- [ ] Tests: unit tests against **synthetic** fixtures (do not commit OneTeam data), plus a live
      smoke test against OneTeam behind an env flag.
- [ ] Dogfood: write a real Rule and a DB package on OneTeam with Claude and compare the result
      against what Copilot + the extension produce.

### Phase 2: Components (Rules, Reports, DB Packages, Menu Apps)

Pulled forward into v0.3.0 (2026-10-17). Tenant code such as OneTeam's `MONITORING` package was the
biggest gap in practice.

- [x] Export endpoint #5 runs as the `components` sync category, and the four XML mappers are ported.
      Packages are written by name, and rules use onevizion-ide's `<id>/<id>_SQL.sql` +
      `_metadata.json` layout. Every type gets an `index.json`.
- [x] CDATA and attribute-carrying text are read correctly. The extension's mappers drop them.
      Two more fixes over the extension: class-6 rules with no HTTP call are still listed, and both
      the `WIDGET` and `EXTERNAL_WIDGET` tags are read.
- [ ] Live check against OneTeam. Which component types can the token's user export? Each one
      needs export permission; a 403 is recorded as a note.
- [ ] Lookup tools over the indexes (`ov_components_list`, rule chain tracing via IDNUM metadata).
- [ ] Revisit when the GraphQL API ships (expected in the next couple of months, per Mike). It
      could replace the export-XML path.

### Phase 3a: Live records and chat (v0.4.0, 2026-11-11)

Generic tools that tenant-specific plugins (first: Onevizion/oneteam-claude) build on.
No tenant-specific names live in this repo.

- [x] `ov_trackors_read`, `ov_chat_read`, `ov_chat_post` (preview → confirm_code → post → read-back),
      with 11 unit tests on synthetic fixtures.
- [x] Live check on OneTeam (2026-11-11): record read, chat read and post *preview* work. TRACKOR_KEY
      is only returned when listed in `fields`.
- [x] Real post on OneTeam (2026-11-11): one approved test message to a record's chat. It read back
      from the chat and showed in the record's chat-log memo field. That field mixes `\r` and `<br/>`
      line breaks; `htmlToText` now counts each pair once.
- [x] Decision: `protected` does not block chat posts (they are ordinary user activity, guarded by
      the confirm step); it still blocks code-changing writes (component import, SQL).
- [x] v0.5.0 (2026-12-27): `search` on `ov_trackors_read` (the GET filters accept no date ranges) and
      `ov_trackors_update`. Rules can swallow their own errors, so success means the read-back
      matches, not HTTP 200. `protected` warns but does not block, as for chat posts.
- [x] Real `ov_trackors_update` writes on an instance (2026-12-27): 73 approved record updates, all read
      back as expected, about 1 second per record. Selector fields accept the target's TRACKOR_KEY.

- [x] v0.6.0 (2026-12-29): `ov_trackors_create`. Plain key filters match partially, so parents are resolved
      with a quoted (exact) read, and the quoted key is sent when the plain one is ambiguous. Previews checked
      on a live instance.
- [ ] First real `ov_trackors_create` write. `parents` in the create call, quoted or plain, is so far only
      known from the API spec; the read-back reports a parent that was not linked.

### Phase 3: Write paths (guarded)
- [ ] `ov_sql_test` with a row cap.
- [ ] `ov_component_submit`: dry run → diff + messages → explicit confirm → import → read-back.
- [ ] A PreToolUse hook that blocks a submit to a host flagged `"protected": true` in `instance.json`,
      such as prod.

### Phase 4: Distribution and reach
- [ ] Org rollout: add `extraKnownMarketplaces` + `enabledPlugins` snippets to the README for team repos.
- [ ] Add evals (`claude plugin eval`): canned tasks such as "write a rule that sets X when Y",
      graded against GUIDE_DATABASE's Absolute Rules.
- [ ] Explore a hosted MCP endpoint so the plugin reaches claude.ai and Cowork.

---

## Decisions

All six were settled on 2026-10-17, and each one went with the recommendation.

| # | Decision | Outcome |
|---|---|---|
| D1 | Repo/plugin name and GitHub org | **Onevizion** org, repo `onevizion-claude`, plugin `onevizion` (commands `/onevizion:…`). An org owner creates the repo. |
| D2 | Cache location | **Project-local** `.onevizion/cache/<host>/` (gitignored). `.onevizion/instance.json` is committed and holds the URL only. |
| D3 | Multi-instance credentials | **Layered.** userConfig default URL + sensitive token, then `~/.config/onevizion/hosts.json` (0600), then `OV_TOKEN_<HOST>` env. `instance.json` selects the host. |
| D4 | Server language | **TypeScript/Node**, porting onevizion-ide's code and bundled to one committed JS file. Requires Node ≥ 18. |
| D5 | Guide ownership | **onevizion-ide stays the source.** This repo imports the guides at a pinned commit, rewrites them for Claude, and sends fixes upstream as PRs. |
| D6 | Write-back | **Read-only v1.** `ov_sql_test` and `ov_component_submit` come in phase 3, behind a forced dry run, a diff, explicit confirmation, and a protected-host hook. Amended 2026-11-11: `ov_chat_post` (phase 3a) is the first write, behind a preview + confirm_code. Amended 2026-12-27: `ov_trackors_update` (field values on records) works the same way. Amended 2026-12-29: `ov_trackors_create` (one new record) too, with a one-time code. |
