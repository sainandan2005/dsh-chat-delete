# Proposal: a deletion contract in the session persistence seam

Status: **draft** — written to be filed as an issue (or a discussion) on
[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness). It is not a patch; it specifies the
behaviour a patch would have to preserve.

---

## Summary

DSH can archive a Session but cannot delete one. Every deletion feature therefore has to compose the log directory, the
projection cache, and the workspace registry from outside, and at least five third-party plugins do exactly that, each
with different guarantees. I propose the seam owns the operation: one `remove` on `sessionPersistence`, one composed
registry path, one invalidation, one event.

## Current behaviour, from the shipped packages

- `@deepseek-ai/dsh-session-persistence-jsonl`, README: *"Nothing deletes session files — logs accumulate under `root`
  until removed externally; the seam has no deletion API."*
- `@deepseek-ai/dsh-workspace`, `src/types.ts`: *"`detachSession` … Never touches the session's own stored log."*
- `@deepseek-ai/dsh-api-session-controller`: the roster is a Host read (`list`); it has no removal notification, so a
  plugin that deletes a log must also force the client to re-list.
- `@deepseek-ai/dsh-session-query`, `src/corpus.ts`: the roster's corpus is `persistence.list()` ∪ **`ctx.sessions.list()`**,
  so a Session the Host still holds stays listed even after its log is deleted. `AgentHandle.dispose()` belongs to the
  creating consumer and `ctx.agents.get()` returns a bare `Agent`, so no plugin can release one. A removal contract that
  does not also define what happens to a resident Session leaves deletion half-done.
- A community handbook already advises treating permanent deletion as an offline storage migration, because plugin-side
  log mutation crosses contracts the seam is supposed to hold.

There is also an open community discussion about the missing *unarchive* path. Deletion and reversal are the same
contract from two directions and should be designed together.

## Why this matters more than "one missing button"

- **Safety.** A plugin deleting logs while the Host holds a live Session can race the append path. Only the backend
  knows whether the window is open.
- **Consistency.** Five implementations clear workspace/archive/pin state differently. Some rewrite storage files
  directly; each DSH format change breaks them differently.
- **Privacy.** "Archive" is routinely mistaken for "delete". Users have no in-product way to remove history, and the
  logs are plain files under `DSH_HOME`.
- **Portability.** Deletion semantics differ between backends (JSONL today; a database backend would need its own).

## Proposed contract

### 1. `SessionPersistence.remove`

```ts
abstract class SessionPersistence {
  /**
   * Permanently remove a stored Session and every artifact this backend owns
   * for it (all retained format generations).
   *
   * Semantics:
   * - Rejects with SessionInUseError while a write owner holds the Session.
   * - Idempotent: an absent id resolves.
   * - Durable on resolution: a crash after resolution never restores the log.
   * - Removes descendants? No — lineage is a caller concern (see `removeTree`).
   */
  abstract remove(id: SessionId, options?: SessionPersistenceRemoveOptions): Promise<void>
}
```

Delete-on-disk while a reader holds the file is backend-defined; the contract only states the *in-use* rule, which is
what plugin authors actually need. Backends decide whether to unlink immediately or mark-and-sweep.

### 2. Composed removal in the workspace layer

```ts
abstract class WorkspaceRegistry {
  /**
   * Remove a Session from every durable projection the registry owns:
   * membership, archive set, pin set. Idempotent, and independent of whether
   * the log still exists.
   */
  abstract forgetSession(sessionId: SessionId): Promise<void>
}
```

Two methods, not one, so a caller can forget a Session whose log was removed out-of-band (for example by an export tool
or a migration) without deleting anything.

### 3. Cache invalidation

`sessionProjectionCache` drops the record on `remove` (it already treats records as disposable, so this is a delete plus
the existing change event).

### 4. One event

```ts
interface Events {
  /** A Session was permanently removed; every projection must drop it. */
  'session/removed'(request: { sessionId: SessionId }): void
}
```

The Session controller's roster should react to it, so connected clients remove the row without polling or a client-side
`refresh()`.

## Semantics that need an explicit decision

| Question | Options | Recommendation |
|---|---|---|
| A Session attached to a live Agent | refuse / stop-and-dispose / stop-then-remove | Refuse by default; expose `dispose` on the Agent/registry first, then allow stop-then-remove |
| Subagent descendants | caller-driven / cascading | Provide `removeTree(sessionId)` as a convenience that delegates to `remove` per id |
| Attachments | untouched / reference-counted / opt-in GC | Reference-count in `attachment-local`; never delete a blob still referenced |
| Worktrees and other provider resources | best-effort / transactional | Keep the archive follow-up mechanism (`workspace/session-removed`), do not invent a second one |
| Archive state | must be cleared / may remain | Clear: an archived id with no log is permanent invisible debt |
| Irreversibility | hard delete / trash-then-purge | Start with hard delete + API; the trash layer is a product decision on top |

## Alternatives considered

1. **Do nothing; document that logs can be removed externally.** Stops the ecosystem from racing the append path, but
   leaves a privacy gap users will solve badly.
2. **Only document a plugin recipe.** Already de facto the case; five implementations prove it does not converge.
3. **Expose deletion only through a CLI offline mode.** Safest, but requires the Host to be stopped — unacceptable for
   a desktop chat product.

## Compatibility and migration

- Additive: new abstract members. A backend that does not implement them fails at compile time, which is the point.
- No format change: removal deletes artifacts; it does not write.
- Plugins that already delete by hand are unaffected until they choose to migrate.

## Open questions

- Should `remove` also purge exported artifacts the Harness owns (ZIP exports, spill directories)?
- What is the minimum retention/audit record of a deletion (an ignorable `session/removed` event, or nothing)?
- Does the telemetry that can upload a Session prefix need an explicit deletion receipt to stop uploads of a deleted
  log?
- Should the UI require typing the title to confirm bulk/destructive deletes, or is a two-step dialog enough?

## Prior art this would replace

[dsh-plugin-session-cleaner](https://www.dshplugin.store/plugin/gcggcg/dsh-plugin-session-cleaner),
[dsh-delete-chat](https://www.dshplugin.store/plugin/abangbang/dsh-delete-chat),
[dsh-session-delete](https://github.com/biezhixiwodainiwanzhangba/dsh-session-delete),
[dsh-purge-session](https://github.com/dinhdev666/dsh-purge-session),
[dsh-session-management](https://www.dshplugin.store/plugin/cokiscarazo-rgb/dsh-session-management) — and this
repository. See [`PRIOR-ART.md`](PRIOR-ART.md) for what each does beyond deletion.
