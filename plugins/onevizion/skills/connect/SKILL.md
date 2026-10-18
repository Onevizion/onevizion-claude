---
name: connect
description: Point the current project at a OneVizion instance, get its API token stored safely outside the chat, verify it, and do the first artifact sync. Use when the user wants to set up, connect, switch, or configure a OneVizion instance for this project, or when a OneVizion token is missing or rejected.
argument-hint: "[instance URL]"
allowed-tools: mcp__plugin_onevizion_onevizion__ov_status, mcp__plugin_onevizion_onevizion__ov_connect, mcp__plugin_onevizion_onevizion__ov_set_token, mcp__plugin_onevizion_onevizion__ov_sync
---

# Connect this project to a OneVizion instance

Guide the user through these steps in order, keeping each message short.

## Hard rule: tokens never go through the chat

Never ask the user to paste an API token into the chat, and never pass one to any tool or command.

If the user pastes one anyway:
- Don't use it.
- Tell them it is now in this conversation's transcript.
- Tell them to regenerate it in OneVizion, then store the new one through the browser page in step 4.

## 1. Check the current state

Call `ov_status`. If it already shows an instance, ask whether to keep it or switch.

## 2. Get the instance URL

- If the arguments include a URL, use it: `$ARGUMENTS`.
- Otherwise ask for one, e.g. `https://yourcompany.onevizion.com`.
- If `ov_status` showed a plugin default URL, offer it.

## 3. Write the project config

1. If the host looks like production, ask whether to mark it **protected**. Future write tools will
   refuse protected instances.
2. Call `ov_connect` with `url`, and with `protected: true` if the user said yes.

## 4. Get a token, if one isn't already available

If `ov_connect` reports `token.available: true`, go to step 5.

Otherwise:

1. Tell the user: *"I'm opening a page in your browser. Paste your OneVizion API token there
   (access:secret). It goes straight to the plugin, not to me."*
2. Call `ov_set_token`. It waits up to two minutes while the user finishes in the browser.
3. Handle the result:
   - **`saved: true`**: say it was verified, then go on to step 6. The save already proved the
     token works, so step 5 is not needed.
   - **`saved: false` with a `page_url`**: the user hasn't finished yet.
     - If no browser window opened, give them the `page_url` to open themselves.
     - Wait for them to say they're done, then go to step 5.
   - **Expired, or too many failed attempts**: offer to open a new page.

**If no browser can be used** (an SSH session, a headless machine, or a page that won't load),
give the `fallback_command` from the result as a `bash` code block. Ask them to run it in a
terminal on the machine where Claude Code is running. It prompts for the token with input hidden,
and they enter it there. Don't run that command yourself.

## 5. Verify

Call `ov_status` with `check_auth: true`.
- On success, go on.
- On a 401, the token was rejected: go back to step 4.

## 6. First sync

If `ov_status` shows nothing cached, or the user agrees to refresh, call `ov_sync`. It downloads
everything, including the instance's own DB packages, rules, reports and widgets, and can take a
few minutes.

Summarize the result in one line per category with its status and counts. Mention any `notes`. A
`components` note about 403 means the token's user can't export that component type; that is a
OneVizion permission, not a plugin problem.

## 7. Wrap up

Tell the user:
- The cache lives at the reported `cache_dir` and is git-ignored.
- `.onevizion/instance.json` holds the URL only. Commit it so teammates target the same instance.
  Also commit the `.gitignore` change if `ov_connect` reported `gitignore: added`.
- `/onevizion:sync` refreshes the cache, and `/onevizion:status` shows where things stand.
