# Chat deletion

DeepSeek Harness archives chats: archiving hides a chat but keeps its stored
transcript on disk forever. This bundle adds a real delete for the Web GUI.

## What it does

Right-click a chat in the sidebar (or use its **…** menu) and choose
**Delete permanently…**. The confirmation names the chat and warns that the
action cannot be undone. Confirming removes the chat immediately; no reload is
needed.

Deleting removes, for the chosen chat and every subagent transcript it
produced:

- the stored Session log directory under `DSH_HOME/sessions/` (the transcript
  and its older format generations);
- that chat's derived projection-cache checkpoint;
- its workspace membership, archive entry, and pin entry.

Before anything on disk disappears, the chat is archived with
`stopActivity`, so running work stops and the shipped providers schedule
their own archive follow-ups (background jobs, schedules, Git worktrees).

## When deletion is refused

A chat that is still attached to a live Agent — the chat you have open, or one
that is generating a response — is refused with **"This chat is open. Switch
to another chat, then delete it."** Its log has an open write handle, so
removing the directory underneath it is not safe. Switch away from the chat
first; its row then stays deletable.

A chat that no longer exists resolves as **"This chat no longer exists."**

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
`{ "ok": true, "deleted": <count> }` on success. The browser half registers a
row in `sidebar.workspaces.session.menu.item` and a dialog in `shell.overlay`.
