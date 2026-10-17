---
name: status
description: Show which OneVizion instance this project targets, whether its API token works, and how fresh the local artifact cache is.
allowed-tools: mcp__plugin_onevizion_onevizion__ov_status
---

# OneVizion status

Call `ov_status` with `check_auth: true`, then summarize it in a few lines:

- **Instance:** the URL and where it came from (`instance.json` or the plugin default). Add
  "protected" if it is.
- **Token:** whether one is available and its source, and whether the auth check passed. Never
  show a token value.
- **Cache:** for each synced category, its status, counts, and how long ago it synced. If there is no
  cache, say that.
- Then any `warnings` and `next_steps`. Where a next step matches a command, name it:
  `/onevizion:connect` for setup or token problems, and `/onevizion:sync` for a missing or stale cache.
