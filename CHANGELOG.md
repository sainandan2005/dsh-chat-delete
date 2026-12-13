# Changelog

## 1.2.0

- **DSH 0.3.0 port.** The Host half no longer calls `connection.requestRejection()`, a member the 0.3.0 Connection
  service removed. That call threw `TypeError: ctx.connection.requestRejection is not a function` inside the route
  handler before any response was written, so the Web server's last-resort guard answered an empty **HTTP 400** for
  every delete — and the browser, unable to parse an empty body, could only render the literal text `HTTP 400`.
- The fence is unchanged in effect and now owned by the Host: both routes declare `auth: 'required'`, and the shipped
  Connection service applies its Host/Origin check plus credential verification through `webserver/authorize` before
  dispatch. `inject` therefore drops `connection`.
- `engines.dsh: "^0.3.0-rc.1"` pins the API level, so a future breaking release refuses to load instead of mounting a
  route that throws. The manifest previously declared no DSH requirement at all, which is why 0.3.0 accepted a bundle
  verified on 0.2.2-rc.5.
- New **route contract test** mounts the real `apply()` into a context with no `connection` service and drives every
  wire case (`200`, `404`, `405`, `413`, `415`, `400`), plus asserts both routes declare `auth: 'required'`. That is the
  regression test the removed API would have tripped.
- `docs/UPGRADING.md` records the compatibility gate, the exact set of DSH surfaces this bundle consumes, and the
  procedure for re-verifying after a DSH upgrade.

## 1.1.0

- A chat that is loaded but idle is no longer refused. The Host keeps a Session and its Agent resident after the
  operator switches away, so the old residency check reported "This chat is open" for chats that were not open. Deletion
  now follows the shipped lifecycle signal (`AgentStatus === 'running'`, the same one `workspace/session-activity` uses).
- A deleted chat whose Session the Host still holds no longer reappears as an **Ungrouped** row. The roster
  (`sessionQuery.listSessions`) lists resident Sessions even after their log is gone, and no plugin may release one, so
  the Host now announces every purged id through the shipped `api-session/removed` relay: each connected browser applies
  it as a list mutation and drops the row at once. The delete also keeps the chat's archive entry while it is resident,
  so a later re-list (a page reload in the same app run) still hides it; reconciliation clears those entries and any
  stale archive/pin entries left by an earlier process.
- The dialogs no longer wait for `sessions.refresh()`. That call was the cause of two reported symptoms: a deleted chat
  reappearing under Ungrouped because the roster was stale, and a bulk dialog stuck on "Deleting 1 of 1…" because the
  refresh it awaited never settled. The delete is now independent of it.
- New read-only `POST /chat-delete/archived` reports which archived ids still resolve to a stored transcript. The bulk
  action combines it with the page's own record of hidden chats, so it never offers a chat whose delete would only hide
  a row.
- A running turn no longer refuses the delete by itself: it is stopped with `agent.cancel({ kind: 'user' })` and the
  delete waits up to 8 s for it to settle. Only a turn that outlives the window refuses, with `409 chat-delete/running`.
- The success payload also reports `stopped` (turns stopped) and `hidden` (resident rows kept behind the archive filter).
- A resident Session's projection checkpoint can be written again *after* its log is deleted (the quit path flushes
  the projection cache), which would leave derived state — titles, stats — on disk for a chat that no longer exists.
  The reconciliation pass now prunes checkpoints that resolve to no stored log, so "permanent" means the derived state
  goes too. Four such leftovers from earlier test deletes were removed on the first pass.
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
