# onevizion-claude

A Claude Code plugin that gives Claude what the
[OneVizion IDE](https://github.com/IKAMTeam/onevizion-ide) VS Code extension gives Copilot.
It provides a local, searchable copy of a OneVizion instance's DDL, Trackor schema, and REST API
spec, plus the OneVizion PL/SQL, API, and widget coding guides.

**Status:** Phase 0 scaffold. The only tool so far is `ov_status`. See [PLAN.md](PLAN.md).

## Install

```
/plugin install onevizion --marketplace Onevizion/onevizion-claude
```

When you enable the plugin, it asks for an optional **default URL** and **API token**
(`access:secret`). The token is stored in your OS credential store.

## Point a project at an instance

Commit `.onevizion/instance.json` in the repo where you write OneVizion code:

```json
{ "url": "https://yourinstance.onevizion.com" }
```

Never put a token in that file. The server looks for the token in this order:

1. The env var `OV_TOKEN_<HOST>`, e.g. `OV_TOKEN_YOURINSTANCE_ONEVIZION_COM`.
2. `~/.config/onevizion/hosts.json` (mode 600):
   `{"hosts": {"yourinstance.onevizion.com": {"token": "access:secret"}}}`
3. The plugin's `api_token` option. This is used only when the instance matches its `default_url`.

Add `.onevizion/cache/` to the repo's `.gitignore`.

## Develop

```bash
cd plugins/onevizion/server && npm ci && npm test && npm run build
```

`dist/index.mjs` is committed so that installs need no `npm install`. Rebuild and commit it with every
change under `src/`. To try the working copy:

```bash
claude --plugin-dir ./plugins/onevizion
```

To validate the manifests:

```bash
claude plugin validate .
```
