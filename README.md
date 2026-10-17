# onevizion-claude

A Claude Code plugin that gives Claude what the
[OneVizion IDE](https://github.com/IKAMTeam/onevizion-ide) VS Code extension gives Copilot.
It provides a local, searchable copy of a OneVizion instance's DDL, Trackor schema, and REST API
spec, plus the OneVizion PL/SQL, API, and widget coding guides.

**Status:** v0.2.0, Phase 1 in progress. Connect and sync work; the lookup tools and coding guides
are next. See [PLAN.md](PLAN.md).

## Install (once per person)

The repo is private, so you need read access to it and to be signed in to GitHub with git
credentials (`gh auth login` is enough).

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
3. Gives you a command to run **in your own terminal** that stores the API token (`access:secret`).
   The token is entered hidden and checked against the instance. It is saved to
   `~/.config/onevizion/hosts.json` with mode 600, and it never goes through the chat.
4. Verifies the token and runs the first sync into `.onevizion/cache/<host>/`.

Afterwards you can run:

- `/onevizion:sync [ddl] [scheme] [apidefinition]` to refresh the cache.
- `/onevizion:status` to show the instance, token health, and cache age.

The server looks for a token in this order:

1. The env var `OV_TOKEN_<HOST>`, e.g. `OV_TOKEN_YOURINSTANCE_ONEVIZION_COM`.
2. `~/.config/onevizion/hosts.json`, which is what the set-token command writes.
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
