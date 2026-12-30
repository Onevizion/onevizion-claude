# onevizion-claude

A Claude Code plugin that gives Claude what the
[OneVizion IDE](https://github.com/IKAMTeam/onevizion-ide) VS Code extension gives Copilot.
It provides a local, searchable copy of a OneVizion instance's DDL, Trackor schema, and REST API
spec, plus the OneVizion PL/SQL, API, and widget coding guides.

**Status:** v0.6.0. Connect and sync work, including the instance's own DB packages, rules,
reports and widgets. v0.4.0 adds live record reads (`ov_trackors_read`), chat reads
(`ov_chat_read`) and a guarded chat post (`ov_chat_post`, preview then confirm). v0.5.0 adds
search conditions to record reads and a guarded field update (`ov_trackors_update`). v0.6.0 adds a
guarded record create (`ov_trackors_create`). The lookup tools
and coding guides are next. See [PLAN.md](PLAN.md).

## Install (once per person)

The repo is internal to the Onevizion GitHub org, so you need to be an org member and signed in to
GitHub with git credentials (`gh auth login` is enough).

```bash
claude plugin marketplace add Onevizion/onevizion-claude
```

```bash
claude plugin install onevizion@onevizion
```

Start a new Claude Code session after installing.

To update later:

```bash
claude plugin marketplace update onevizion
```

```bash
claude plugin update onevizion@onevizion
```

## Set up a project

In a Claude Code session opened in the repo where you write OneVizion code, run:

```
/onevizion:connect https://yourinstance.onevizion.com
```

This command:

1. Writes `.onevizion/instance.json`, which holds the URL only. Commit it.
2. Adds `.onevizion/cache/` to `.gitignore`.
3. Opens a page in your browser where you paste the API token (`access:secret`). The page checks
   the token against the instance and saves it to `~/.config/onevizion/hosts.json` (mode 600). The
   token never goes through the chat.
4. Runs the first sync into `.onevizion/cache/<host>/`. The sync covers:
   - platform DDL;
   - trackor types and fields;
   - the REST API spec;
   - the instance's own DB packages, rules, reports and menu-app widgets, under `components/`.

Afterwards you can run:

- `/onevizion:sync [ddl] [scheme] [apidefinition] [components]` to refresh the cache.
- `/onevizion:status` to show the instance, token health, and cache age.

The server looks for a token in this order:

1. The env var `OV_TOKEN_<HOST>`, e.g. `OV_TOKEN_YOURINSTANCE_ONEVIZION_COM`.
2. `~/.config/onevizion/hosts.json`, written by the browser page. For SSH or headless sessions,
   there is a terminal fallback command instead. Set `OV_NO_BROWSER=1` to skip opening a browser.
3. The plugin's `api_token` option (`/plugin` → onevizion → *Configure options*). This is used only
   for its own `default_url` host.

## Develop

```bash
cd plugins/onevizion/server && npm ci && npm test && npm run build
```

`dist/` is committed so that installs need no `npm install`. Rebuild and commit it with every change
under `src/`, and bump `version` in `plugin.json` (users only receive updates when it changes).

To try the working copy:

```bash
claude --plugin-dir ./plugins/onevizion
```

To validate the manifests:

```bash
claude plugin validate .
```
