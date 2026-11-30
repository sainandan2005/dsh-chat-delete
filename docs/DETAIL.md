# Chat deletion

DeepSeek Harness archives chats: archiving hides a chat but keeps its stored
transcript on disk forever. This bundle adds a real delete for the Web GUI.

## What it does

Choose **Delete permanently…** from a chat's **…** menu. The confirmation names
the chat and warns that the action cannot be undone. Confirming removes the chat
immediately; no reload is needed. Deleting the chat you have open is allowed: the
browser half archives it first, which clears the open selection, then removes it.

The sidebar-foot action beside Settings opens the same confirmation for **every
archived chat at once**, names the count, and purges them one at a time; chats
that survive are reported by count. It only offers chats that still have a
stored transcript.

Deleting a chat that DSH still has loaded while the app runs cannot unload it (plugins cannot release a live Session),
so the row is removed from every open window immediately (the Host announces it through DSH's own `api-session/removed`
relay) and kept behind the sidebar's archived filter in case a page reload re-lists it. Close and reopen DSH to clear it
completely; the plugin removes the leftover archive entry at the next start.

Deleting removes, for the chosen chat and every subagent transcript it produced:

- the stored Session log directory under `DSH_HOME/sessions/` (the transcript
  and its older format generations);
- that chat's derived projection-cache checkpoint;
- its workspace membership, archive entry, and pin entry.

Before anything on disk disappears, a turn that is still running is stopped the
way the Stop button stops it, and the delete waits (up to 8 s) for it to settle.
The chat is then archived with `stopActivity`, so the shipped providers schedule
their own archive follow-ups (background jobs, schedules, Git worktrees).

## When deletion is refused

A chat whose running turn ignores the stop and outlives the settle window is
refused with **"This chat is still finishing a response. Stop it, then delete the
chat."** Only then is its log writer still live. A chat that is merely loaded —
switched away from, not generating — is not refused.

A chat that no longer exists resolves as **"This chat no longer exists."** A chat
whose log is already gone but whose id is still archived, pinned, or accounted is
repaired instead: its bookkeeping and leftover checkpoint are cleared.

## What it does not remove

- Attachments (images and files) are content-addressed and shared between
  chats and forks, so they are left in place.
- A Git worktree created by the deleted chat is reclaimed by the shipped
  archive follow-up; if that cleanup loses a race with the log removal it
  logs a warning and the worktree directory may remain on disk.
- Other chats are untouched, including a fork made from the deleted chat.

## Verification

The Host half answers `POST /chat-delete/delete` with
`{ "sessionId": "<id>" }` behind the connection trust fence, and reports
`{ "ok": true, "deleted": <count>, "cleared": <count>, "stopped": <count> }` on
success. The browser half registers a row in
`sidebar.workspaces.session.menu.item`, an action in `sidebar.footer.action`, and
two dialogs plus a notice in `shell.overlay`.
