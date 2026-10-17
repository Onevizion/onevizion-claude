---
name: sync
description: Refresh the local cache of OneVizion artifacts (DDL, trackor types and fields, REST API spec) for the project's instance. Use when the user asks to sync, refresh, re-download, or update OneVizion schema or DDL, or when ov_status says the cache is missing or stale.
argument-hint: "[ddl] [scheme] [apidefinition]"
allowed-tools: mcp__plugin_onevizion_onevizion__ov_status, mcp__plugin_onevizion_onevizion__ov_sync
---

# Sync OneVizion artifacts

1. Work out which categories to sync from `$ARGUMENTS`. Valid ones are `ddl`, `scheme`, and
   `apidefinition`; with no arguments, sync all three. Ignore anything else in the arguments and
   tell the user it was skipped.
2. Call `ov_sync`, passing `categories` only if a subset was asked for.
3. If it fails because no instance or token is configured, point the user to `/onevizion:connect`.
4. Otherwise report one line per category: status and the key counts. Use files for DDL, trackor
   types and fields for the scheme, and paths and operations for the API spec. Add any `notes`,
   and give the `cache_dir` path once.

A category listed as `failed` kept its previous copy. Say so, so the user knows the old data is
still there.
