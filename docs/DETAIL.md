![A Session row actions menu with a Delete session row, and its confirmation dialog](preview.svg)

# Delete a session, permanently

This plugin adds two ways to remove a DSH session and the conversation log it keeps on disk. There is **no undo, no trash and no restore path** — read the warning below before you use it.

## How to use it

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

## What is removed

- the session's log directory and its subagent logs
- the persisted projection-cache row
- the workspace account entry, plus archive and pin entries
- the `--<cwd>--` project directory, once no session remains in it

## What is left alone

- content-addressed attachments shared with other sessions (there is no reference counting)
- the SQLite full-text index, until its next search reconciles against the persistence listing
- large tool output spilled into the OS temp directory

## Limits

- **A live session cannot be deleted.** `AgentHandle.dispose()` is a capability held only by the Agent's creator, so the tool fails with `in-use` for the session you are chatting in. Restart DSH and delete it cold.
- **The HTTP route is loopback-only.** The sidebar action posts to `/_dsh/session-deleter/delete` with the `x-dsh-session-deleter` header, which forces a CORS preflight that no other origin can satisfy.

## Before you install

- **Deletion is irreversible.** DSH keeps no recovery path for a deleted session.
- **Back up what you cannot lose.** Copy the session's log directory if you might want it later.
- **Try it on a scratch session first**, so you know exactly what disappears.

Turning the plugin off removes the menu row and the `delete_session` tool. Deleted content does not come back.
