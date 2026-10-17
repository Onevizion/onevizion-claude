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

## Rules
- API tokens (`access:secret`) must never appear in tool output, logs, the cache, or committed files.
- Phase 1 is read-only. Any write endpoint (`components/imports/run`, `sql/test`) needs a dry run
  and explicit user confirmation.
