# Changelog

## 1.1.0

- A chat that is loaded but idle is no longer refused. The Host keeps a Session and its Agent resident after the
  operator switches away, so the old residency check reported "This chat is open" for chats that were not open. Deletion
  now follows the shipped lifecycle signal (`AgentStatus === 'running'`, the same one `workspace/session-activity` uses).
- A deleted chat whose Session the Host still holds no longer reappears as an **Ungrouped** row. The roster
  (`sessionQuery.listSessions`) lists resident Sessions even after their log is gone, and no plugin may release one, so
  the delete keeps (or adds) the chat's archive entry: the sidebar's archive filter hides the row until the app restarts.
  A reconciliation pass then clears those entries, and also drops stale archive/pin entries left by an earlier process.
- New read-only `POST /chat-delete/archived` reports which archived ids still resolve to a stored transcript. The bulk
  action combines it with the page's own record of hidden chats, so it never offers a chat whose delete would only hide
  a row.
- A running turn no longer refuses the delete by itself: it is stopped with `agent.cancel({ kind: 'user' })` and the
  delete waits up to 8 s for it to settle. Only a turn that outlives the window refuses, with `409 chat-delete/running`.
- The success payload also reports `stopped` (turns stopped) and `hidden` (resident rows kept behind the archive filter).
- **Bulk delete**: a sidebar-foot action purges the whole archived set after one confirmation naming the count, one
  Host call per chat, with a partial-failure report. The action renders only while the archived set holds a chat that
  still exists.
- The browser half archives the chat through the shipped `uiWorkspace.archiveSession(…, { stopActivity: true })` before
  calling the route, so deleting the chat you have open clears the selection first and leaves no view bound to a removed
  log.
- Contract test covers idle-versus-running admission, the settle window, a running subagent, the ungrouped-chat shape,
  resident ghosts, and the reconciliation pass.

## 1.0.1

- Deletion is now idempotent from the bookkeeping side: when a Session's stored log is already gone but its id is still
  archived, pinned or accounted by a workspace, the operation clears those references and the leftover projection
  checkpoint instead of answering `404`. This repairs a row left behind by a half-finished or out-of-band deletion.
- A locked log now reports `409 chat-delete/locked` with recovery guidance instead of a raw filesystem error.
- An unreadable Session artifact reports `500 chat-delete/unreadable` naming the id.
- The success payload distinguishes `deleted` (log directories removed) from `cleared` (session ids forgotten) and
  reports `alreadyGone`.
- Contract test covers the orphaned-reference repair path, an **ungrouped chat** (on disk but owned by no workspace) and
  the phase order of a chat that still has to be archived before its log is removed.

## 1.0.0

- Initial bundle: trust-fenced `POST /chat-delete/delete` Host route and a `Delete permanently…` Session-menu row with a
  confirmation dialog.
- Purges the stored log directory, the projection-cache checkpoint, and workspace membership, archive and pin entries,
  including subagent transcripts.
- Refuses a Session that still has a live Agent, because DSH exposes no way to release the in-memory Session.
