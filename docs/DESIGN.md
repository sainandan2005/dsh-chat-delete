# Design notes

This document is the engineering rationale behind `dsh-chat-delete`: which harness invariants constrain the change, how
the purge pipeline respects them, and what a first-class API in the harness would need to look like.

Everything here was checked against DSH `0.3.0-rc.1`, whose packages ship their `src/` alongside `lib/`. File paths in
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
   README). The append path can recreate a file behind a deletion it does not observe. **Never delete under a writer
   that is producing events**: a loaded-but-idle Session still owns its writer (the agent lifecycle attaches one to
   every published session), which is why the pipeline stops running turns and settles them rather than
   inspecting residency, and why the browser half archives the chat first so no view keeps appending to it.
4. **Derived state is disposable; durable state is not.** Projection checkpoints and the in-memory projection registry
   may be dropped or rebuilt. Workspace records and archive/pin sets are durable user state and must be cleaned through
   their public methods, never by rewriting `workspace.json`.
5. **Archive is not deletion.** `archiveSession` is reversible and deliberately keeps the log. A deletion feature must
   not reuse the archive set as if it were a purge queue.

---

## 3. The purge pipeline

```
deleteChat(sessionId, { runningGraceMs })
  │
  ├─ 0. existence        persistence.stat(id) ── absent, unreferenced ──▶ 404 not-found
  ├─ 1. descendants      persistence.list() → parentSession chain
  ├─ 2. stop + settle    for each target: agent.status === 'running' → agent.cancel({ kind: 'user' })
  │                      wait (≤ 8 s, polled) for running → idle ── still running ──▶ 409 running
  ├─ 3. follow-up        registry.archiveSession(id, { stopActivity: true })
  │                      best-effort: a refusal is logged, not fatal
  ├─ 4. logs             for each id: stat(id).location.path → rm(dirname)
  ├─ 5. cache            storageDomain.get('session_projcache')
  │                        .table('sessions').deleteMany(ids)
  ├─ 6. bookkeeping      workspaces: detachSession(id)
  │                      registry:   keep/add archive entry for a resident id,
  │                                  unarchive an unloaded one, unpin
  └─ 7. announce         ctx.emit('api-session/removed', id) for every target
```

### Why each phase is where it is

**0–2 before any mutation.** The largest irreversible action in the design is `rm`. Everything that can reject a
request happens before it.

**2 before 3–4.** Deleting is the confirmation, so a turn that is still running is stopped through the same call the
shipped archive admission makes (`agent.cancel({ kind: 'user' })`), and the Host waits, bounded, for the Agent to leave
`running`. The wait is what keeps the log writer from racing the removal; the timeout is what keeps a wedged turn from
wedging the delete forever — it becomes a refusal instead.

**3 before 4.** `archiveSession(..., { stopActivity: true })` is the shipped extension point where providers register
follow-ups (the worktree plugin reclaims a clean, unreferenced checkout there). Running it while the log is still
readable is what lets those providers find what they need. It is best-effort because the turns are known to have
settled (phase 2) and a bookkeeping refusal must not block a confirmed deletion.

**4 before 5–6.** If removal fails halfway, the chat is still present and nothing else has been touched. If removal
succeeds and a later step fails, the chat is already gone from every listing: the projection filters sessions without a
header, and an orphaned cache record or workspace id is invisible, self-healing debt rather than a resurrected row.

**Best-effort 5–6.** After the transcript is unrecoverable, returning a failure would be a lie the user cannot act on.
Each failure is logged with enough detail to repair it by hand (`chat-delete: ... failed`).

**7 last.** `api-session/removed` is a client list mutation: announcing it before the durable state settled would drop the
row while a later failure left the chat still present. Emitting it after bookkeeping also means a browser that re-lists
immediately finds the archive entry already durable.

### Descendants

Subagent sessions are ordinary sessions whose header carries `parentSession`. They are hidden from the sidebar
(`origin: 'subagent'`) but they are transcripts of the deleted chat, so they are purged with it — breadth-first over the
parent chain, bounded at 500 ids, and any descendant that is still running is stopped and awaited like the target.

---

## 4. Concurrency and the running-turn rule

The Host keeps a Session and its Agent **loaded** after the operator switches away; "loaded" is not "open". The first
version of this plugin treated a loaded Agent as a blocker, which meant a chat the operator had closed hours earlier was
refused with "this chat is open" — a false positive reported against `dsh-chat-delete`.

The shipped lifecycle signal is narrower, and it is public: `@deepseek-ai/dsh-agent/src/archive-admission.ts` answers
the `turn` family of `workspace/session-activity` only while `lookup(sessionId)?.status === 'running'`
(`AgentStatus = 'idle' | 'running'`), and its `workspace/session-stop` handler cancels exactly that Agent. Archive — the
shipped reversible operation — therefore admits a chat that is loaded but idle, and stops a running turn when the
operator confirms. Deletion follows the same rule because it is the same question.

The one remaining hazard is the open write handle: a turn that refuses to settle keeps its writer live, so the delete
waits up to 8 s and then refuses (`chat-delete/running`) rather than racing the append path. On Windows the log is
opened with `FILE_SHARE_DELETE`, and on both platforms the claim is a kernel semaphore rather than a file lock, so a
removal *can* succeed under a writer — this bundle simply declines to rely on that when the turn itself did not settle.

A second-order consequence is the interesting one: after a successful delete the Host may still hold the in-memory
`Session` object for a deleted path, and **nothing lets a plugin release it**. `AgentHandle.dispose()` belongs to the
consumer that created the Agent, while `ctx.agents.get()` hands out a bare `Agent` with no teardown. The roster is built
from `sessionQuery.listSessions()`, whose corpus is `persistence.list()` ∪ `ctx.sessions.list()` (`dsh-session-query`,
`src/corpus.ts`) — the second half lists resident Sessions **even when their stored log is gone**.

Two things follow, and the first version of the fix had neither. The Client has a removal relay: it applies
`api-session/removed` as a list mutation (`handleSessionRemoved` in `dsh-api-session-controller`'s client manager), and
the session controller emits that event on `session/disposed`. A plugin may emit the same event, so the Host announces
every purged id and each connected window drops the row immediately — no roster refresh, which a plugin cannot make
reliable and which would re-list a resident Session anyway. Second, while the Session stays resident a page reload
re-lists it, so the delete keeps the chat's archive entry: the shipped sidebar hides archived rows, and the entry is
cleared by reconciliation once the process no longer holds the Session.

Earlier versions relied on `sessions.refresh()` for this and exposed two failure modes that users hit: rows reappearing
under **Ungrouped** (membership cleared, roster stale) and a bulk dialog stuck on "Deleting 1 of 1…" because the refresh
it awaited never settled. The delete now has no dependency on that call at all.

---

## 5. Security model

The route is destructive, so its admission is explicit and narrow:

| Layer | Control | Failure |
|---|---|---|
| Transport | `auth: 'required'` on the route — the Connection service's `webserver/authorize` listener applies the Host/Origin fence plus the browser login cookie | `401` / `403` before any Host work |
| Method | `POST` only | `405` |
| Media type | exactly `application/json` | `415` |
| Body size | 16 KiB ceiling, stream drained past it | `413` |
| Identity | `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` — the stored-id shape, no path segments | `400` |
| Path safety | the target must be a session directory: absolute, not a filesystem root; the path comes from the backend, never from the request | `500` |
| Authority | no agent tool; the operation exists only behind a human click | — |

The plugin deliberately exposes **no** model-facing tool. Irreversible deletion is a user-authority action: an agent
that could call it would let a prompt-injected conversation delete history.

The companion route `POST /chat-delete/archived` is **read-only** and sits behind the same fence; it returns only the
archived ids that still resolve to a stored transcript, so the bulk surface can avoid offering a chat that no longer
exists. It accepts no session id and performs no mutation.

---

## 6. Failure modes

| Failure | Result | Recovery |
|---|---|---|
| Running turn that ignores the stop | `409 chat-delete/running`, nothing touched | Stop it yourself, retry |
| Unknown or already-deleted id | `404 chat-delete/not-found` | — |
| Log gone, Session resident (ghost of a delete) | `200` with `hidden: 1`; the row is removed from every window and kept behind the archive filter for a re-list | None — a restart drops the Session and reconciliation clears the entry |
| Log gone, id still referenced | `200`, references and cache checkpoint cleared | None needed — this is the repair path |
| A duplicate delete request for one chat | one `200` and one `404` (or two repairs) | Harmless: the purge is idempotent |
| Log locked by another process | `409 chat-delete/locked`, nothing further removed | Close the other process, retry |
| `rm` fails for another reason | `500 chat-delete/remove-failed`; earlier targets may be gone, later ones untouched | Retry after resolving the cause |
| Archive refused before purge | logged; purge continues | Provider reconciles on its own |
| Projection-cache delete fails | logged; delete still reports success | Stale record is invisible and costs one tail replay |
| Checkpoint recreated for a resident Session after the delete (quit-time flush) | no user-visible effect | Reconciliation prunes checkpoints that resolve to no stored log at the next start |
| `detachSession` / `unarchive` / archive-hide fails | logged; delete still reports success | Id is invisible (header gone) and pruned on the next mutation |
| A window misses the removal announcement (disconnected socket) | its row stays until that window's next list read | Reload that window |

---

## 7. Decision log

| # | Decision | Rejected alternative | Reason |
|---|---|---|---|
| D1 | Profile bundle, no fork | Patch `app.asar` / fork DSH | Bundles are the supported extension path; a fork would rot on every release. |
| D2 | Raw fenced route | Typert Remote | Remote namespaces need generated schema artifacts a third-party bundle cannot produce. |
| D3 | Legacy menu slot | Replace the workspace browser | The slot is documented for exactly this: external rows before Archive, owner-managed dismiss. |
| D4 | Stop, settle, then delete | Refuse a loaded session | "Loaded" is not "open" (see §4); refusing residency produced false "this chat is open" errors. A running turn is stopped and awaited instead. |
| D5 | Archive before purge | Purge only | Reuses `workspace/session-stop` and follow-up admission instead of duplicating job/schedule/worktree cleanup. |
| D6 | Logs before bookkeeping | Bookkeeping first | Failure then degrades to "hidden", never "resurrected". |
| D7 | Delete descendants | Parent only | Subagent transcripts are part of the chat; leaving them defeats "permanent". |
| D8 | Bulk over the archived set | Selection UI | The shipped sidebar exposes single-session and archived-set seats; multi-select would mean replacing the workspace browser. |
| D9 | No agent tool | `delete_chat` tool | Destructive, irreversible, user-authority only. |
| D10 | MIT, no dependencies | Bundled client build | Plain module-loader factory keeps the browser half auditable in one file. |
| D11 | Archive through the client's own flow first | POST only | `uiWorkspace.archiveSession` stops work and clears the open selection, so the UI never keeps showing a conversation whose log is being removed. |
| D12 | Announce removal with `api-session/removed` | Wait for `sessions.refresh()` | The Client already applies that event as a list mutation; a refresh is unreliable from a plugin, re-lists resident Sessions, and a hung one wedged the UI (reported as a dialog stuck on "Deleting 1 of 1…"). |
| D13 | Keep an archive entry while the Session is resident | Assume the row is gone after the announcement | A page reload re-lists a resident Session; the archive filter is what keeps it hidden until the process drops it and reconciliation clears the entry. |
| D14 | Read-only `/chat-delete/archived` route | Client infers from the archive set | The bulk surface must not offer a chat whose delete would only re-hide a row; only the Host can tell which archive entries still resolve to a transcript. |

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
