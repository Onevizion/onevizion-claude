# onevizion-claude

This is a Claude Code plugin + marketplace that downloads OneVizion platform artifacts (DDL,
Trackor schema, OpenAPI spec) into a local cache and exposes them to Claude through an MCP server
and skills. The design and phases are in [PLAN.md](PLAN.md). Keep PLAN.md current when a decision changes.

## References
- Upstream VS Code extension: `~/GitHub/IKAM/onevizion-ide`. The endpoint logic is in
  `src/*/infrastructure/api/`, and the guides are in `resources/copilot-instructions-runtime/`.
- Example output of the extension (OneTeam, 2026-10-06): `~/GitHub/Onevizion/OneVizion DDL`.
  It is internal tenant data. **Never commit it, or anything derived from it, as test fixtures.**
  Use synthetic fixtures.

## Layout and build
- The marketplace is `.claude-plugin/marketplace.json`, and the plugin is `plugins/onevizion/`.
- The MCP server is `plugins/onevizion/server/`. It is TypeScript, run via `.mcp.json` as
  `node ${CLAUDE_PLUGIN_ROOT}/server/dist/index.mjs`.
- `npm test` uses node:test with `--experimental-strip-types`. Keep the source erasable-syntax
  only (no enums or parameter properties), and import sibling files with `.ts` extensions.
- `npm run build` typechecks and then esbuild-bundles to `dist/index.mjs` (the MCP server) and
  `dist/set-token.mjs` (the user-run token CLI). **Commit dist with every src change, and bump
  `version` in plugin.json.** The build injects that version into the server. Pin deps exactly. Do not add a `package.json` at the plugin root, because Claude Code
  would auto-install from it.
- Check the result with `claude plugin validate .` and `claude --plugin-dir ./plugins/onevizion mcp list`.

## Rules
- API tokens (`access:secret`) must never appear in tool output, logs, the cache, or committed files.
- Every write needs a preview/dry run and explicit user confirmation. `ov_chat_post` does this with
  a confirm_code bound to host + chat + text, `ov_trackors_update` with one bound to the change and the records' current values, `ov_trackors_create` with a one-time code, because the same create can run twice; `components/imports/run` and `sql/test` will need a
  dry run too.
- Keep this repo tenant-agnostic: it may become public. No tenant trackor types, field names or
  internal processes in code, docs or tests. Tenant-specific skills go in their own repo (e.g.
  Onevizion/oneteam-claude for OneTeam).
