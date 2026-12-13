# dsh-chat-delete

**Permanent chat deletion for DeepSeek Harness — a case study in extending an event-sourced harness without forking it.**

[![CI](https://github.com/sainandan2005/dsh-chat-delete/actions/workflows/ci.yml/badge.svg)](https://github.com/sainandan2005/dsh-chat-delete/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-0A0E14)](LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.1-CC0000)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/verified%20on-Windows%20Desktop-0A0E14)](#verification)

DeepSeek Harness ships **Archive** for a chat. Archive hides the session and moves it out of every list — but the
event-sourced log, the projection checkpoint, and the workspace accounting all stay on disk, with no UI or contract to
remove them. This repository adds the missing operation as a *profile bundle*: no fork, no patched `app.asar`, one
authenticated Host route and one sidebar slot.

It is also intentionally a small engineering document. The [`docs/`](#repository-map) folder explains the harness
internals the change touches, surveys the plugins that solved this before me, records what was and was not verified, and
argues for the upstream API that would make this plugin unnecessary.

---

## At a glance

| | |
|---|---|
| **Surface** | `⋯` / right-click menu on any chat → **Delete permanently…**; a sidebar-foot action → **delete every archived chat at once** |
| **Removes** | the session log directory, its projection-cache checkpoint, workspace membership, archive and pin entries, and all subagent transcripts of that chat |
| **Stops first** | a turn that is still running is stopped (`agent.cancel`) and given up to 8 s to settle; only a turn that refuses to settle refuses the delete |
| **Resident rows** | a chat whose Session the Host cannot unload is dropped from every open window at once and kept behind the archive filter, then cleaned up on the next app start |
| **Ships as** | a local DSH profile bundle (`dsh.bundle.patch` + a browser half in `dsh.client`) |
| **Targets** | DSH `0.3.0-rc.1`, Windows 11, Desktop profile |
| **Verified** | contract + route tests on Node 24; live route fence, client slots, and bundle activation on DSH `0.3.0-rc.1` |
| **Not verified** | the end-to-end delete through the UI on `0.3.0-rc.1` (last manual pass: `0.2.2-rc.5`), an automated rendering test, a non-Windows run — see [VERIFICATION.md](docs/VERIFICATION.md) |

---

## The gap, in the harness's own words

The shipped persistence backend documents the absence itself:

> **Nothing deletes session files** — logs accumulate under `root` until removed externally; the seam has no deletion API.

`@deepseek-ai/dsh-session-persistence-jsonl`, README, *Known Limitations*

The workspace registry can archive, unarchive, pin and detach a session, and it deliberately never touches a stored log:

> `detachSession` … **Never touches the session's own stored log.**

`@deepseek-ai/dsh-workspace`, `src/types.ts`

So the capability has to be composed from three owners that do not know about each other: Session persistence (the
log), the projection cache (derived per-session state), and the workspace registry (the sidebar's bookkeeping). That
composition *is* the interesting engineering problem, and it is what this repository is about.

---

## What it does

```mermaid
flowchart LR
  A["Session menu row<br/>sidebar.workspaces.session.menu.item"] --> B["Confirmation dialog<br/>shell.overlay"]
  A2["Archived-set action<br/>sidebar.footer.action"] --> B2["Bulk confirmation<br/>shell.overlay"]
  B -->|"POST /chat-delete/delete"| C{"required route auth<br/>Host/Origin + credential fence"}
  B2 -->|"POST /chat-delete/delete, once per chat"| C
  C -->|"401 / 403"| X["Refused before any Host work"]
  C -->|"owner peer"| D["deleteChat()"]
  D --> E0["0 · stop running turns<br/>agent.cancel + bounded settle"]
  E0 --> E["1 · archive(stopActivity)<br/>schedule follow-ups"]
  E --> F["2 · remove log directories<br/>target + subagent transcripts"]
  F --> G["3 · projection cache<br/>deleteMany(ids)"]
  G --> H["4 · registry bookkeeping<br/>detach · hide while resident · unpin"]
  H --> I["5 · api-session/removed<br/>every window drops the row"]
  I --> J["200 { ok, deleted, hidden }"]
```

The ordering is the design, not an implementation detail:

0. **Stop, don't ask.** Deleting is the confirmation, so a turn still running is cancelled the way the user's own stop
   does (`agent.cancel({ kind: 'user' })`) and the Host waits up to 8 s for it to settle. A loaded-but-idle chat — the
   common case after switching away — is deleted without stopping anything. Only a turn that ignores the stop refuses
   the delete, because only then is its log writer still live.
1. **Archive with `stopActivity` first.** That is the shipped mechanism for admitting archive follow-ups such as
   Git-worktree reclamation. It runs while the log still exists, so those providers can read it.
2. **Remove the stored logs.** The backend resolves each session's physical artifact, so the plugin never guesses a
   path: it asks `sessionPersistence.stat(id)` for `location.path` and removes that session's own directory.
3. **Drop the derived checkpoint.** Projection-cache records are disposable, but leaving one behind leaves a chat's
   title and stats on disk after a "permanent" delete.
4. **Clear the registry.** Workspace membership and pins are cleaned, and the archive entry is kept only while the
   Session is still resident so a re-list cannot bring the row back. Best-effort: if one of those writes fails the
   transcript is already gone, and the sidebar projection already hides a session whose header is missing — so the UI
   converges on "gone" instead of breaking.
5. **Announce the removal.** `ctx.emit('api-session/removed', id)` is the same relay the session controller emits when it
   disposes a Session; every connected browser applies it as a list mutation and drops the row immediately, with no
   roster refresh to wait on.

---

## Install

DSH Desktop manages its own profile, so the bundle is installed through the app or the plugin-manager tool rather than
`dsh plugin --profile desktop`:

1. **Plugins → Add plugin** and choose this directory (local path install), or
2. `plugin_manager` action `install_bundle` with this directory as the target.

Then use **⋯ → Delete permanently…** on a chat, or the sidebar-foot action to purge every archived chat. The Host half
is a route on the running Web server; the browser half registers into the sidebar menu, the sidebar foot, and the
overlay layer.

> The package is `@local/chat-delete` and marked `"private": true` on purpose: this is a profile bundle, not an npm
> package. Renaming it only changes the Loader row.

Upgrading DSH itself? See **[docs/UPGRADING.md](docs/UPGRADING.md)** — the compatibility gate, the exact surface list to
check against a release, and the re-verification procedure.

---

## How it is built

**Host half — [`index.js`](index.js).** A Cordis plugin declaring `inject: ['webServer']`. It registers
`POST /chat-delete/delete` with `auth: 'required'` — DSH's own `webserver/authorize` fence rejects an untrusted
authority or a missing credential before the handler runs — validates the wire body
(`application/json`, 16 KiB ceiling, session-id whitelist), and composes the purge from the existing services:
`sessionPersistence`, `workspaceRegistry`, `storageDomain`, and the in-memory `sessions`/`agents` registries (for
residency and the `running` status the shipped archive admission also uses). A second, read-only route —
`POST /chat-delete/archived` — reports which archived ids still resolve to a stored transcript.

**Browser half — [`client.js`](client.js).** A module-loader plugin that registers a row in
`sidebar.workspaces.session.menu.item` (the documented legacy seat rendered before the built-in Archive action), an
archived-set action in `sidebar.footer.action`, two confirmation dialogs and one notice in the frame-wide
`shell.overlay`. Deleting a chat goes through the shipped `uiWorkspace.archiveSession(…, { stopActivity: true })` first:
that stops a running turn and, when the chat is the one on screen, clears the selection — so the UI never keeps pointing
at a log the Host is about to remove. The Host call itself is a document-relative `fetch`, the same carrier the shipped
`open-in-app` plugin uses, and the Host then announces the removal through `api-session/removed`, so every open window
drops the row without any roster refresh. The bulk action purges the archived set one chat at a time through the same
route, so a single failure does not abort the batch; it acts only on chats the report says still exist.

**Resident rows.** The roster (`sessionQuery.listSessions`) lists every Session the Host still holds, even after its log
is deleted, and no plugin may release one (`AgentHandle.dispose()` is the creating consumer's capability). Deleting the
row therefore uses the shipped removal relay: the Host emits `api-session/removed` — the same event the session
controller emits when a Session is disposed — and every connected browser drops the row through its normal list mutation,
with no roster refresh to wait on or hang. While the Session stays resident, the delete also keeps the chat's archive
entry so that a later re-list (a page reload within the same app run) still hides it; the reconciliation pass clears
those entries once the Session is gone, and drops projection checkpoints that reappear for a deleted resident Session
(the quit path can flush one), so derived state — titles, stats — does not outlive the delete either.

Why a raw route instead of a Typert Remote? A third-party bundle cannot generate the Typert schema artifacts that the
shipped `dsh-api-*` packages compile against; a fence-guarded route is the supported pattern for plugin-owned Host
operations, and it keeps the client dependency-free.

---

## Design decisions

| Decision | Alternative | Why |
|---|---|---|
| Delete a loaded chat | Refuse any session still attached to an Agent | "Loaded" is not "open": the Host keeps Session and Agent objects resident after the operator switches away, so a residency check refuses deletes the user can plainly see are safe. The shipped archive admission (`workspace/session-activity`) calls a chat busy only while the Agent's status is `running`; deletion follows that same signal. |
| Stop, then wait | Refuse a running chat | The user already confirmed an irreversible action; making them find Stop first is ceremony. The stop is the user's own (`agent.cancel({ kind: 'user' })`), and the bounded settle wait keeps the log writer from racing the removal. |
| Archive first | Delete directly | The `workspace/session-stop` and `workspace/session-archived` events are the shipped extension points for *stopping work* and *reclaiming resources*. Reusing them keeps the plugin from re-implementing job/schedule/worktree cleanup. |
| Delete logs before registry rows | Registry first | A failed log removal after detaching would leave an invisible-but-present transcript; deleting first means any later failure degrades to "hidden", never "resurrected". |
| Best-effort bookkeeping | Fail the whole delete | After the transcript is irrecoverable, a cache or membership write failure must not tell the user the delete failed. |
| Keep a hidden archive entry for a resident chat | Detach and clear every reference | The roster lists a Session the Host still holds even without its log, so clearing bookkeeping alone made deleted chats reappear under **Ungrouped**. The archive entry is the only lever that hides a row without unloading it, and reconciliation removes it after a restart. |
| Bulk over the archived set, one route call per chat | A batch Host route | The archived set is what the sidebar already exposes; per-chat calls reuse the same validation and partial-failure story the single delete has, with no second wire contract to keep in sync. |
| No agent tool | `delete_chat` tool | Irreversible deletion is user authority. The Harness's plugin guidance keeps destructive, authority-bearing actions out of the model's tool set. |
| Trust-fenced route | Unauthenticated localhost route | The fence enforces Host/Origin trust and the browser login cookie, so a local page cannot trigger deletion by CSRF. |

More, including failure modes and the `FILE_SHARE_DELETE` question: **[docs/DESIGN.md](docs/DESIGN.md)**.

---

## Verification

Everything below was run against the installed build, not inferred from source:

```text
$ node test/delete-contract.test.mjs
chat-delete contract test: PASS
$ node test/route-contract.test.mjs
chat-delete route contract test: PASS
```

The contract test drives the real `deleteChat` against a fake Host context and asserts: target + subagent transcripts
are purged and unrelated sessions are untouched; an **idle-but-loaded** Agent does not block; a **running** turn is
cancelled and the delete proceeds once it settles; a turn that refuses to settle refuses the delete with
`chat-delete/running` **before** any archive, stat, cache or bookkeeping call; an unknown id reports not-found with no
disk work; an orphaned reference is repaired; a **resident ghost** is hidden rather than refused; every purged chat is
announced through `api-session/removed` and a refusal announces nothing; reconciliation drops archive/pin entries that
no longer resolve and leaves real chats and resident ghosts alone; and archive precedes removal, which precedes
bookkeeping.

The **route contract test** mounts the real `apply()` into a Host context that has **no `connection` service**, then
drives each handler exactly as the Web server would: a valid delete answers `200` with the success payload, an unknown
id answers JSON `404`, and the owned refusals answer `405` / `413` / `415` / `400` with their codes. It also asserts
both routes declare `auth: 'required'`. If a handler reached for a removed service member again, the test would fail
with the thrown error instead of a status — which is exactly the regression that shipped as an empty HTTP 400 on
DSH 0.3.0.

Live checks on the running Host:

| Check | Result |
|---|---|
| `POST /chat-delete/delete` without browser auth | **401** from the connection fence |
| `POST /chat-delete/archived` without browser auth | **401** from the connection fence |
| `POST /chat-delete/<unknown>` (no such route) | **405** from the static fallback |
| Client slot `sidebar.workspaces.session.menu.item` | occupant `chat-delete.menu`, active |
| Client slot `sidebar.footer.action` | occupant `chat-delete.bulk`, active |
| Client slot `shell.overlay` | occupants `chat-delete.dialog`, `chat-delete.bulk-dialog`, `chat-delete.toast`, active |
| Bundle installation | `application: applied`, row `include:chat-delete` |

The 401/405 pair is what proves the route exists *and* is fenced: an unregistered POST path answers 405, so the 401 can
only come from the registered route's required-auth fence. Full commands, environment, and the unverified remainder:
**[docs/VERIFICATION.md](docs/VERIFICATION.md)**.

---

## Limits, stated plainly

- **A chat whose turn refuses to stop cannot be deleted.** Deleting stops a running turn the way the Stop button does and
  waits up to 8 s for it to settle. A turn that outlives that window keeps its log writer live — the refusal says which
  chat is still working, and retrying after Stop succeeds. A chat that is merely loaded (switched away from, not
  generating) is deleted without ceremony.
- **A deleted chat can stay resident until DSH restarts.** The Host cannot unload a Session from a plugin, so the delete
  tells every window to drop the row (`api-session/removed`) and hides it behind the archive filter in case a page
  reload re-lists it. Close and reopen DSH to clear the leftover entry completely; the plugin's reconciliation pass also
  removes it then.
- **A chat whose log is already gone can still be repaired.** Deleting it again clears the stale archive, pin and
  workspace entries and the leftover projection checkpoint instead of answering "not found" — the cleanup is
  idempotent, so a half-finished earlier attempt never leaves a row that can't be removed.
- **Attachments are not removed.** Image and file blobs are content-addressed and shared between chats and forks;
  deleting them with one chat could corrupt another. Prior art with reference counting covers this.
- **Worktree reclamation is a follow-up, not a transaction.** If the archive follow-up loses its race with log removal,
  it logs a warning and the worktree directory may remain.
- **Bulk delete covers the archived set, not arbitrary selection.** The shipped sidebar exposes single-session and
  archived-set seats to plugins; multi-select would require replacing the workspace browser rather than extending it.
  The foot action purges the archived set one chat at a time and reports any that survive.
- **UI verification is manual, not automated.** The slot registrations and Host routes were verified live, and the
  author exercised the menu row, both dialogs, the bulk action and the open-chat delete by hand on Windows Desktop.
  There is no automated rendering test, and no non-Windows run.

---

## Prior art

This is not the first implementation, and pretending otherwise would be bad engineering. At least five published
plugins solve the same gap, two of them further than this one (trash-first restore, attachment reference counting,
batch export, stopping a running agent). They are surveyed in **[docs/PRIOR-ART.md](docs/PRIOR-ART.md)**, with what each
does better.

This repository's differentiator is deliberately narrow: an *explainable, contract-first* reference implementation —
one route, one slot, no DOM access, no internal-storage editing — plus the upstream argument for moving deletion behind
the persistence seam instead of letting every plugin mutate logs.

---

## The upstream proposal

`docs/UPSTREAM-PROPOSAL.md` is a ready-to-file issue for the DSH repository: add a deletion operation to
`sessionPersistence`, define who clears workspace/projection state, specify live-session semantics, and document the
Windows locking facts. After five independent implementations, the interesting question is no longer *whether* the
capability should exist, but *which layer owns the invariant*.

---

## Repository map

```text
index.js                     Host plugin: trust-fenced route + purge pipeline
client.js                    Browser plugin: menu row, archived-set action, dialogs, notice
cordis.patch.yml             Profile row inserted by the bundle
locale/                      Plugin Manager metadata (en, zh)
docs/DESIGN.md               Harness internals, invariants, failure modes, decision log
docs/UPGRADING.md            DSH upgrade gate, consumed surfaces, re-verification procedure
docs/PRIOR-ART.md            Ecosystem survey and honest positioning
docs/UPSTREAM-PROPOSAL.md    Deletion API proposal for the DSH persistence seam
docs/VERIFICATION.md         Commands, evidence, unverified remainder
test/delete-contract.test.mjs  Node contract test for the destructive path
test/route-contract.test.mjs   Node route test for the HTTP surface (mounts with no `connection` service)
.github/workflows/ci.yml     Syntax + contract test on every push
```

## Development

```bash
node --check index.js && node --check client.js   # syntax
node test/delete-contract.test.mjs                # destructive-path contract
node test/route-contract.test.mjs                 # HTTP surface contract
```

No build step, no runtime dependencies, no bundler: the Host half is plain Node ESM and the browser half is a plain
module-loader factory.

## License

[MIT](LICENSE) © Sainandan Mannepalli
