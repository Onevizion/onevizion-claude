---
name: sync
description: Refresh the local cache of OneVizion artifacts for the project's instance — platform DDL, trackor types and fields, the REST API spec, and the instance's own DB packages, rules, reports and widgets. Use when the user asks to sync, refresh, re-download or update OneVizion schema, DDL or tenant code, or when ov_status says the cache is missing or stale.
argument-hint: "[ddl] [scheme] [apidefinition] [components]"
allowed-tools: mcp__plugin_onevizion_onevizion__ov_status, mcp__plugin_onevizion_onevizion__ov_sync
---

# Sync OneVizion artifacts

1. **Pick the categories.** Read them from `$ARGUMENTS`.
   - Valid categories are `ddl`, `scheme`, `apidefinition` and `components`.
   - With no arguments, sync everything.
   - Ignore any other argument and tell the user it was skipped.
2. **Call `ov_sync`.** Pass `categories` only when the user asked for a subset.
3. **No instance or token configured:** if the sync fails for that reason, point the user to
   `/onevizion:connect`.
4. **Report the result.** Give one line per category with its status and key counts:
   - **ddl:** files per type.
   - **scheme:** trackor types and fields.
   - **apidefinition:** paths and operations.
   - **components:** DB packages, rules, reports and menu apps.

   Then add any `notes`, and give the `cache_dir` once.

A category marked `failed` kept its previous copy, so say that the old data is still there.

A `components` note about 403 means the token's user isn't allowed to export that component type.
That is a OneVizion permission, not a plugin problem.
