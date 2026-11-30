# Changelog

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
