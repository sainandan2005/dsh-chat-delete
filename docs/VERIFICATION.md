# Verification

What was actually run, on what, and what remains unproven. The point of this file is that a reviewer can tell the two
apart.

## Environment

| | |
|---|---|
| DSH | `0.2.2-rc.5` (Desktop packaging, `app.asar`) |
| Profile | `desktop` |
| OS | Windows 11 |
| Node (test runtime) | `v24.11.0` |
| Install mode | local directory bundle, linked into the profile |

## 1. Contract test

```bash
node --check index.js
node --check client.js
node test/delete-contract.test.mjs
```

```text
chat-delete contract test: PASS
```

The test imports the real `deleteChat` from `index.js` and drives it against a fake Host context built from real
filesystem fixtures (ten temporary session directories, one with a child and a grandchild). It asserts:

- the target **and its subagent descendants** are removed; an unrelated session's directory is untouched;
- the projection-cache delete receives exactly the purged ids;
- every purged id is detached from each workspace, and the archive entry is cleared;
- a **loaded-but-idle** Agent does not block: the chat is deleted and nothing is cancelled;
- a **running** turn is cancelled (`agent.cancel`) and, once it settles, the delete proceeds;
- a running turn that ignores the stop is refused with `chat-delete/running` inside the grace window, with **no**
  archive, cache or bookkeeping call (the refusal precedes the destructive work);
- the same rule covers a running subagent transcript, naming it in the refusal;
- an unknown id reports `chat-delete/not-found` without touching disk;
- an **orphaned reference** (log already gone, id still archived) is repaired: the call succeeds with
  `alreadyGone: true`, the stale archive entry is cleared, and the cache checkpoint is still removed;
- an **ungrouped chat** (on disk, but owned by no workspace and not archived or pinned) deletes: the log is removed,
  the courtesy archive is rolled back, no pin entry is touched, and the idempotent detach is still attempted;
- a **resident ghost** (log gone, Session still held by the Host) is not a 404: it reports `hidden: 1` and keeps an
  archive entry so the row is filtered out instead of appearing under Ungrouped;
- **every purged chat is announced through `api-session/removed`** — the shipped relay the Client applies as a list
  mutation — and a refused delete announces nothing;
- **reconciliation** drops archive and pin entries that no longer resolve, leaves entries whose log exists or whose
  Session is resident, hides a visible resident ghost that still has events (a blank, unmaterialized Session is left
  visible), and prunes projection checkpoints that resolve to no stored log while keeping a stored chat's checkpoint;
- ordering: the courtesy archive precedes the removal `stat`; log removal precedes cache cleanup, which precedes
  bookkeeping, which precedes the removal announcement.
- the delete path itself never calls `sessions.refresh()`, so a stalled roster refresh cannot wedge a dialog.

Run it: `node test/delete-contract.test.mjs` (Node 24, no dependencies).

## 2. Live Host checks

Run against the running Desktop Host at its Web URL.

| Probe | Expected | Observed |
|---|---|---|
| `POST /chat-delete/delete` with a JSON body, no browser cookie | `401` from the connection trust fence | **401** |
| `POST /chat-delete/archived` without a browser cookie | `401` from the connection trust fence | **401** |
| `POST /chat-delete/not-a-route` (unregistered path) | static fallback | **405** |
| `GET /chat-delete/delete` (wrong method) | fence first, so `401` | **401** |

The pair `401` / `405` is the useful signal: an unregistered POST path is answered by the fallback with 405, so a 401 on
the real path can only come from the registered route's own admission line. It proves both registration and the fence
order without a browser session.

### 2a. Resident-ghost evidence from the field

A bulk delete removed three archived chats correctly on disk, yet the sidebar showed all three again under **Ungrouped**.
After the plugin was reloaded with the resident-ghost fix, its reconciliation pass archived exactly those three ids in
`workspace.json`:

```text
archivedSessionIds: [session-9f7e9d53-…, session-9377caa8-…, session-65e11f59-…]
```

They are the ids whose stored logs the delete had already removed, so the only way reconciliation could find them was the
Host's resident `Session` list — proving the roster was listing deleted sessions because the Host still held them, not
because their logs survived. Their rows were hidden behind the archive filter without any further delete, and the logs,
bookkeeping and projection checkpoints stayed deleted.

The current build goes further: it announces each purged id through `api-session/removed`, which the Client applies as a
list mutation, so the row is dropped rather than only filtered out. That relay is asserted in the contract test; the
browser-side effect is not (see §5).

### 2a2. Leftover checkpoints pruned in the field

Deletes performed before the reconciliation pass ran left four projection checkpoints behind — the resident Sessions'
quit-time flush recreated them after their logs had been deleted. After the plugin was reloaded with the pruning pass,
exactly those four files disappeared:

```text
session-65e11f59-….json, session-9377caa8-….json, session-9f7e9d53-….json, session-ac730735-….json
```

Every remaining checkpoint belongs to a session whose log is still on disk. So the derived state — titles, stats — no
longer outlives a "permanent" delete, even for a chat the Host could not unload.

### 2b. Bulk-dialog stall

The earlier build awaited `sessions.refresh()` after a delete. Two field symptoms — deleted chats reappearing under
Ungrouped, and a bulk dialog frozen on "Deleting 1 of 1…" — are both consistent with that refresh never settling: the
roster stayed stale while workspace events re-grouped the row, and the dialog's `await` never continued. The current
delete contains no call to `refresh()` at all, so neither symptom can depend on it; the row update rides the removal
relay instead.

## 3. Client registration

Inspected through the live Client slot graph:

| Slot | Occupant | State |
|---|---|---|
| `sidebar.workspaces.session.menu.item` | `chat-delete.menu` (order 550) | active |
| `sidebar.footer.action` | `chat-delete.bulk` (order 900) | active |
| `shell.overlay` | `chat-delete.dialog` | active |
| `shell.overlay` | `chat-delete.bulk-dialog` | active |
| `shell.overlay` | `chat-delete.toast` | active |

Registration proves the browser module loaded and applied. It does not prove the components render.

## 4. Installation

`install_bundle` returned `application: applied`; the profile lists the bundle as `@local/chat-delete` `1.1.0`,
`availability: profile`, one row `chat-delete` → `include:chat-delete`, enabled.

## 5. What was verified by hand

The operator exercised the installed bundle in the Desktop Web GUI after the 1.1.0 reload: the Session-menu row, the
archive flow, the sidebar-foot bulk action, both confirmation dialogs, and the immediate disappearance of the deleted
rows — including deleting the chat that was open at the time. That is a manual pass on one machine, not automation; the
list below is what the repository still cannot claim.

## 6. Not verified

- **Automated rendering tests.** No browser automation was available in the build environment. The dialogs' copy,
  spacing and focus handling, the menu row's appearance, and the foot action's wide/rail rendering are covered only by
  the manual pass in §5.
- **An end-to-end delete driven by a test.** The destructive path is covered by the contract test and the route by the
  fence probes; the two are not exercised together through a real session cookie by any automated test.
- **macOS / Linux.** The Windows-specific behaviour discussed in `DESIGN.md` is reported by prior art and by the
  backend's own README; no non-Windows run was performed.
- **A controlled cold-start test.** The Host half was reloaded through the plugin manager's bundle toggle and the fence
  probes re-run. The Desktop app has since been restarted by the operator: the resident ghosts disappeared and their
  archive entries were pruned, which exercises the cold-load path in the field but not as a repeatable test.

## 7. How to reproduce end to end

1. Create a throwaway chat, send one message, then **archive** it.
2. Right-click its row → **Delete permanently…** → confirm.
3. The row disappears immediately; `DSH_HOME/sessions/<project>/<session-id>/` and
   `DSH_HOME/storages/session_projcache/sessions/<session-id>.json` are gone.
4. `workspace.json` no longer lists the id in `archivedSessionIds` or any workspace's `sessionIds`.
5. For bulk: archive two or three chats, then use the sidebar-foot action → confirm the count. All of them disappear
   in one pass and the notice reports how many were removed.

To check the running-turn rule, send a prompt that takes a while, then use the foot action or a second window to delete
that same chat: the turn is stopped, the delete proceeds, and only a turn that outlives the 8 s settle window is refused.

For a safer first run, copy `DSH_HOME/sessions` before step 2.
