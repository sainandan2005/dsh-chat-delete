# Design notes

This document is the engineering rationale behind `dsh-chat-delete`: which harness invariants constrain the change, how
the purge pipeline respects them, and what a first-class API in the harness would need to look like.

Everything here was checked against DSH `0.2.2-rc.5`, whose packages ship their `src/` alongside `lib/`. File paths in
this document refer to packages inside the installed Harness.

---

## 1. System context

A chat in DSH is a **Session**: an append-only, event-sourced log plus derived read models. Four independent owners
collaborate, and none of them can delete:

| Owner | Service | What it owns | Deletion support |
|---|---|---|---|
| Session persistence | `ctx.sessionPersistence` | The stored log file(s), one directory per Session | **None** — documented as absent |
| Projection cache | `ctx.sessionProjectionCache` over the `session_projcache` storage domain | Per-session checkpoints of log-derived state (titles, stats, outlines) | None, but records are explicitly disposable |
| Workspace registry | `ctx.workspaceRegistry` | Durable workspace records, session membership, archive and pin sets | `detachSession`, `unarchiveSession`, `unpinSession`, `delete(workspaceId)` |
| Live runtime | `ctx.sessions` / `ctx.agents` | In-memory Session objects and attached Agents | None (`Session` has no disposal path exposed to plugins) |

The persistence backend's on-disk layout (from `dsh-session-persistence-jsonl`):

```text
<root>/                         # DSH_HOME/sessions
  --<normalized-cwd>--/         # readable project directory
    <encoded-session-id>/       # session-owned directory
      session.v4.jsonl.zstd     # current generation (vN naming)
```

The projection cache uses the same identity as a KV domain:

```text
DSH_HOME/storages/session_projcache/sessions/<session-id>.json
```

A "permanent delete" therefore means: remove the session directory, delete the domain record, and clear the registry
entries. Each is owned by a different service, which is the entire difficulty.

---

## 2. Invariants the plugin must not break

1. **The log is the only source of truth.** Anything the model sees must be reconstructable from committed events.
   Deleting a log deletes the chat; there is no soft state to preserve. Derived caches may be dropped freely, logs may
   not be edited.
2. **A readable session id must resolve.** If a workspace record keeps an id whose log is gone, that row is a lie, and
   `WorkspaceEntity.sessionIds` filters it out — but the durable record still carries it. Cleanup must remove it, and a
   failure to do so must not resurrect the row.
3. **One live writer per session.** The backend claims single-writer ownership; on POSIX via `flock`, on Windows via "a
   named kernel semaphore derived from that path, with no filesystem footprint" (`dsh-session-persistence-jsonl`,
   README). The append path can recreate a file behind a deletion it does not observe. **Never delete under a live
   writer.**
4. **Derived state is disposable; durable state is not.** Projection checkpoints and the in-memory projection registry
   may be dropped or rebuilt. Workspace records and archive/pin sets are durable user state and must be cleaned through
   their public methods, never by rewriting `workspace.json`.
5. **Archive is not deletion.** `archiveSession` is reversible and deliberately keeps the log. A deletion feature must
   not reuse the archive set as if it were a purge queue.

---

## 3. The purge pipeline

```
deleteChat(sessionId)
  │
  ├─ 0. existence        persistence.stat(id) ── absent ──▶ 404 not-found
  ├─ 1. liveness         agents.get(id) || sessions.get(id) ── live ──▶ 409 active
  ├─ 2. descendants      persistence.list() → parentSession chain
  │                      (each descendant re-checked for liveness)
  ├─ 3. stop + follow-up registry.archiveSession(id, { stopActivity: true })
  │                      best-effort: a refusal is logged, not fatal
  ├─ 4. logs             for each id: stat(id).location.path → rm(dirname)
  ├─ 5. cache            storageDomain.get('session_projcache')
  │                        .table('sessions').deleteMany(ids)
  └─ 6. bookkeeping      workspaces: detachSession(id)
                         registry:   unarchiveSession(id), unpinSession(id)
```

### Why each phase is where it is

**0–2 before any mutation.** The largest irreversible action in the design is `rm`. Everything that can reject a
request happens before it.

**3 before 4.** `archiveSession(..., { stopActivity: true })` is the one shipped extension point that stops a session's
work through each provider's own cancellation path, and `workspace/session-archived` is where providers register
follow-ups (the worktree plugin reclaims a clean, unreferenced checkout there). Running it while the log is still
readable is what lets those providers find what they need. It is best-effort because the user's chat is provably idle
(phase 1) and a bookkeeping refusal must not block a confirmed deletion.

**4 before 5–6.** If removal fails halfway, the chat is still present and nothing else has been touched. If removal
succeeds and a later step fails, the chat is already gone from every listing: the projection filters sessions without a
header, and an orphaned cache record or workspace id is invisible, self-healing debt rather than a resurrected row.

**Best-effort 5–6.** After the transcript is unrecoverable, returning a failure would be a lie the user cannot act on.
Each failure is logged with enough detail to repair it by hand (`chat-delete: ... failed`).

### Descendants

Subagent sessions are ordinary sessions whose header carries `parentSession`. They are hidden from the sidebar
(`origin: 'subagent'`) but they are transcripts of the deleted chat, so they are purged with it — breadth-first over the
parent chain, bounded at 500 ids, each one re-checked for liveness before the purge starts.

---

## 4. Concurrency and the live-session rule

The rule is: **a session attached to an Agent is refused** (`ctx.agents.get(id)` or `ctx.sessions.get(id)`), with a
client-side message telling the user to switch chats first.

That is stricter than strictly required. A third-party implementation
(`dsh-plugin-session-cleaner`) reports that on Windows the log is opened with `FILE_SHARE_DELETE` and the write claim is
the kernel semaphore above, so its directory can be removed while the app still has the session loaded; it only refuses
when a running Agent cannot be stopped. The real blocker is not the file — it is step 7 that does not exist: **DSH
exposes no way to release an in-memory `Session`**, so the Host would keep a live object bound to a deleted path.

This bundle chooses the invariant-preserving behaviour (refuse) over the convenient one (delete and let the stale
object linger), and says so in the README. Lifting it properly requires the harness to expose session disposal, which is
part of the upstream proposal.

---

## 5. Security model

The route is destructive, so its admission is explicit and narrow:

| Layer | Control | Failure |
|---|---|---|
| Transport | `connection.requestRejection(req)` — Host/Origin fence plus the browser login cookie | `401` / `403` before any Host work |
| Method | `POST` only | `405` |
| Media type | exactly `application/json` | `415` |
| Body size | 16 KiB ceiling, stream drained past it | `413` |
| Identity | `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` — the stored-id shape, no path segments | `400` |
| Path safety | the target must be a session directory: absolute, not a filesystem root; the path comes from the backend, never from the request | `500` |
| Authority | no agent tool; the operation exists only behind a human click | — |

The plugin deliberately exposes **no** model-facing tool. Irreversible deletion is a user-authority action: an agent
that could call it would let a prompt-injected conversation delete history.

---

## 6. Failure modes

| Failure | Result | Recovery |
|---|---|---|
| Session still open / running | `409 chat-delete/active`, nothing touched | Switch chats, retry |
| Unknown or already-deleted id | `404 chat-delete/not-found` | — |
| Log already gone, id still referenced | `200`, references and cache checkpoint cleared | None needed — this is the repair path |
| Log locked by another process | `409 chat-delete/locked`, nothing further removed | Close the other window/process, retry |
| `rm` fails for another reason | `500 chat-delete/remove-failed`; earlier targets may be gone, later ones untouched | Retry after resolving the cause |
| Archive refused before purge | logged; purge continues | Provider reconciles on its own |
| Projection-cache delete fails | logged; delete still reports success | Stale record is invisible and costs one tail replay |
| `detachSession` / `unarchive` fails | logged; delete still reports success | Id is invisible (header gone) and pruned on the next mutation |
| Client `sessions.refresh()` fails | row stays until the next refresh | Manual reload |

---

## 7. Decision log

| # | Decision | Rejected alternative | Reason |
|---|---|---|---|
| D1 | Profile bundle, no fork | Patch `app.asar` / fork DSH | Bundles are the supported extension path; a fork would rot on every release. |
| D2 | Raw fenced route | Typert Remote | Remote namespaces need generated schema artifacts a third-party bundle cannot produce. |
| D3 | Legacy menu slot | Replace the workspace browser | The slot is documented for exactly this: external rows before Archive, owner-managed dismiss. |
| D4 | Refuse live sessions | Stop then delete | Cannot release the in-memory Session; see §4. |
| D5 | Archive before purge | Purge only | Reuses `workspace/session-stop` and follow-up admission instead of duplicating job/schedule/worktree cleanup. |
| D6 | Logs before bookkeeping | Bookkeeping first | Failure then degrades to "hidden", never "resurrected". |
| D7 | Delete descendants | Parent only | Subagent transcripts are part of the chat; leaving them defeats "permanent". |
| D8 | No bulk in v1 | Selection UI | The shipped sidebar has no plugin-addressable multi-select; bulk needs a new surface, not a new handler. |
| D9 | No agent tool | `delete_chat` tool | Destructive, irreversible, user-authority only. |
| D10 | MIT, no dependencies | Bundled client build | Plain module-loader factory keeps the browser half auditable in one file. |

---

## 8. What the seam API should look like

Sketch only; the argument lives in [`UPSTREAM-PROPOSAL.md`](UPSTREAM-PROPOSAL.md).

```ts
// @deepseek-ai/dsh-session-persistence
abstract class SessionPersistence {
  /**
   * Permanently remove a stored session and its artifacts.
   * Rejects while a write owner holds the session.
   */
  abstract remove(id: SessionId, options?: { signal?: AbortSignal }): Promise<void>
}
```

with the surrounding contract defined by the harness rather than by each plugin:

- `workspaceRegistry` observes removal and prunes membership/archive/pin atomically (or exposes a `removeSession`
  that composes both);
- `sessionProjectionCache` drops the record;
- sticky, documented semantics for a live session (refuse, or stop-and-dispose);
- one event (`session/removed`) so every connected client can drop the row without a refresh round-trip.
