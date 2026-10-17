---
name: connect
description: Point the current project at a OneVizion instance, get its API token stored safely outside the chat, verify it, and do the first artifact sync. Use when the user wants to set up, connect, switch, or configure a OneVizion instance for this project.
argument-hint: "[instance URL]"
allowed-tools: mcp__plugin_onevizion_onevizion__ov_status, mcp__plugin_onevizion_onevizion__ov_connect, mcp__plugin_onevizion_onevizion__ov_sync
---

# Connect this project to a OneVizion instance

Guide the user through these steps in order. Keep each message short.

## Hard rule: tokens never go through the chat

- Never ask the user to paste an API token, and never pass one to any tool or command.
- If the user pastes a token anyway, don't use it. Tell them it is now in this conversation's
  transcript, that they should regenerate it in OneVizion, and that they should store the new one
  with the command from step 4.
- Never run the set-token command yourself, because it reads the token interactively. The user runs
  it in their own terminal window, not with Claude Code's `!` prefix.

## 1. Check the current state

Call `ov_status`. If it already shows an instance URL, ask whether to keep it or switch.

## 2. Get the instance URL

Use the URL from the arguments if one was given: `$ARGUMENTS`.

Otherwise ask the user for it, e.g. `https://yourcompany.onevizion.com`. If `ov_status` showed a
plugin default URL, offer that.

## 3. Write the project config

If the host looks like production, ask whether to mark it **protected**. Future write tools will
refuse protected instances. Then call `ov_connect` with the `url` and, if they said yes,
`protected: true`.

## 4. Make sure a token is available

If `ov_connect` reports `token.available: true`, go to step 5.

Otherwise, give the user the `set_token_command` from the `ov_connect` result as a `bash` code block.
Tell them to run it in their own terminal window. It asks for the `access:secret` token with input
hidden, checks it against the instance, and saves it to `~/.config/onevizion/hosts.json` (mode 600).

Mention the alternatives briefly:
- set the env var shown in `token.lookup_order`, or
- if this is their main instance, use `/plugin` → onevizion → *Configure options* to set the default
  URL and token. The token is kept in the OS credential store.

Wait for the user to say it is done.

## 5. Verify

Call `ov_status` with `check_auth: true`.
- On success, go on.
- On 401, the token was rejected. The user needs a new token for this host; send them back to step 4.

## 6. First sync

If `ov_status` shows nothing cached, or the user agrees to refresh, call `ov_sync`. It can take a
minute or two. Summarize the result in one line per category: status and counts. Mention any
`notes`, such as trackor types whose fields failed.

## 7. Wrap up

Tell the user:
- the cache lives at the reported `cache_dir` and is git-ignored;
- `.onevizion/instance.json` holds the URL only and should be committed, so teammates target the
  same instance;
- if `ov_connect` reported `gitignore: added`, the `.gitignore` change should be committed too;
- `/onevizion:sync` refreshes the cache later, and `/onevizion:status` shows where things stand.
