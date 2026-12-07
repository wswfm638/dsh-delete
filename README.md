# DSH Session Deleter

A plugin for [DeepSeek Harness](https://deepseek.com/) (DSH) that permanently deletes sessions and their stored conversation logs.

> [!WARNING]
> **Destructive and irreversible.** This plugin removes files from disk. There is no undo, no trash and no restore. Install it only if you are comfortable with that, and try it on a scratch session first. See [What gets removed](#what-gets-removed).

Built and verified against `@deepseek-ai/dsh` **0.2.2-rc.5**.

中文说明：[README.zh-CN.md](README.zh-CN.md)

## Features

- **Sidebar action** — every Session row's `⋯` menu gains **Delete session**. Confirm in the dialog and the session's log directory is removed, the row leaves the sidebar, and the workspace account forgets the session.
- **Agent tool** — the Host half registers `delete_session({ sessionIds: string[] })`, so an agent can delete the sessions you name, in batches of up to 20.
- **Refuses unsafe deletions** — a session that is still live in the process (such as the one you are chatting in) cannot be torn down; the call fails with `in-use` and asks you to restart DSH first.

## Usage

**From the sidebar**

1. Find the target Session in the left list.
2. Open that row's `⋯` actions menu.
3. Choose **Delete session**.
4. Confirm in the dialog.

The row leaves the sidebar and its log directory is removed from disk.

**From an agent**

Ask the agent to delete a session by id, or call the tool directly:

```json
{ "sessionIds": ["session-01234567-89ab-cdef-0123-456789abcdef"] }
```

Up to 20 ids per call.

## Install

1. Clone this repository anywhere on the machine.
2. In DSH, open **Plugins** → **Add plugin** and choose the cloned directory (the folder holding `package.json`).
3. The bundle activates immediately; the menu row appears on every Session row in the sidebar.

### Requirements

A DSH build that ships:

- `@deepseek-ai/dsh-api-session-controller`
- `@deepseek-ai/dsh-client-ui-workspace`
- `@deepseek-ai/dsh-host-webserver`
- the JSONL session-persistence backend

## What gets removed

- the session's log directory and its subagent logs
- the persisted projection-cache row
- the workspace account entry, plus archive and pin entries
- the `--<cwd>--` project directory, once no session remains in it

## What stays

- content-addressed attachments shared with other sessions (there is no reference counting)
- the SQLite full-text index, until its next search reconciles against the persistence listing
- large tool output spilled into the OS temp directory

## Limits

- **Live sessions cannot be deleted.** `AgentHandle.dispose()` is a capability held only by the Agent's creator, so a plugin cannot tear down a session whose Agent is loaded. Restart DSH and delete it cold.
- **The HTTP route is loopback-only.** The sidebar action posts to `/_dsh/session-deleter/delete` with a JSON body and the `x-dsh-session-deleter` header, which forces a CORS preflight that no other origin can satisfy.

## Layout

| File | Role |
|---|---|
| `index.js` | Host half: deletion core, `delete_session` tool, HTTP route |
| `client.js` | Client half: menu row and confirmation dialog |
| `cordis.patch.yml` | Bundle patch inserting the plugin row |
| `locale/` | Plugin-page title, description and detail document |
| `icon.svg`, `docs/` | Display metadata and the detail image |

## Development

```bash
# syntax check both halves
node --check index.js
node --check client.js
```

After editing `index.js` or `client.js`, restart DSH — or toggle the plugin row off and on in **Plugins** — to load the new module generation.

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

This plugin deletes data by design. The authors are not responsible for lost session history, and DSH ships no recovery path for a deleted session. Back up anything you cannot afford to lose.
