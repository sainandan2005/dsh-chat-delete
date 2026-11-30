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
filesystem fixtures (five temporary session directories, one of them with a child and a grandchild). It asserts:

- the target **and its subagent descendants** are removed; an unrelated session's directory is untouched;
- the projection-cache delete receives exactly the purged ids;
- every purged id is detached from each workspace, and the archive entry is cleared;
- a **live** session is refused with `chat-delete/active` and **no** archive, `stat`, cache or bookkeeping call
  happens (the refusal precedes the destructive work);
- an unknown id reports `chat-delete/not-found` without touching disk;
- an **orphaned reference** (log already gone, id still archived) is repaired: the call succeeds with
  `alreadyGone: true`, the stale archive entry is cleared, and the cache checkpoint is still removed;
- an **ungrouped chat** (on disk, but owned by no workspace and not archived or pinned) deletes: the log is removed,
  the courtesy archive is rolled back, no pin entry is touched, and the idempotent detach is still attempted;
- ordering: the courtesy archive precedes the removal `stat`; log removal precedes cache cleanup, which precedes
  bookkeeping.

Run it: `node test/delete-contract.test.mjs` (Node 24, no dependencies).

## 2. Live Host checks

Run against the running Desktop Host at its Web URL.

| Probe | Expected | Observed |
|---|---|---|
| `POST /chat-delete/delete` with a JSON body, no browser cookie | `401` from the connection trust fence | **401** |
| `POST /chat-delete/not-a-route` (unregistered path) | static fallback | **405** |
| `GET /chat-delete/delete` (wrong method) | fence first, so `401` | **401** |

The pair `401` / `405` is the useful signal: an unregistered POST path is answered by the fallback with 405, so a 401 on
the real path can only come from the registered route's own admission line. It proves both registration and the fence
order without a browser session.

## 3. Client registration

Inspected through the live Client slot graph:

| Slot | Occupant | State |
|---|---|---|
| `sidebar.workspaces.session.menu.item` | `chat-delete.menu` (order 550) | active |
| `shell.overlay` | `chat-delete.dialog` | active |
| `shell.overlay` | `chat-delete.toast` | active |

Registration proves the browser module loaded and applied. It does not prove the components render.

## 4. Installation

`install_bundle` returned `application: applied`; the profile lists the bundle as `@local/chat-delete` `1.0.1`,
`availability: profile`, one row `chat-delete` → `include:chat-delete`, enabled.

## 5. Not verified

- **Rendered UI and a real click.** No browser automation was available in the build environment. The dialog's copy,
  spacing, focus handling and the menu row's appearance are unverified against the shipped chrome.
- **A real end-to-end delete of a chat through the browser.** The destructive path is covered by the contract test and
  the route by the fence probes; the two have not been exercised together through a real session cookie.
- **macOS / Linux.** The Windows-specific behaviour discussed in `DESIGN.md` is reported by prior art and by the
  backend's own README; no non-Windows run was performed.
- **A restart.** The bundle was installed live; module hot-reload of a changed Host half requires an app restart, so the
  running process may hold the module as loaded at install time.

## 6. How to reproduce end to end

1. Create a throwaway chat, send one message, then **archive** it.
2. Right-click its row → **Delete permanently…** → confirm.
3. The row disappears immediately; `DSH_HOME/sessions/<project>/<session-id>/` and
   `DSH_HOME/storages/session_projcache/sessions/<session-id>.json` are gone.
4. `workspace.json` no longer lists the id in `archivedSessionIds` or any workspace's `sessionIds`.

For a safer first run, copy `DSH_HOME/sessions` before step 2.
