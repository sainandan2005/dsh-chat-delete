# dsh-chat-delete

**Permanent chat deletion for DeepSeek Harness — a case study in extending an event-sourced harness without forking it.**

[![CI](https://github.com/sainandan2005/dsh-chat-delete/actions/workflows/ci.yml/badge.svg)](https://github.com/sainandan2005/dsh-chat-delete/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-0A0E14)](LICENSE)
[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.2.2--rc.5-CC0000)](https://github.com/deepseek-ai/deepseek-harness)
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
| **Surface** | `⋯` / right-click menu on any chat → **Delete permanently…**, with a confirmation dialog |
| **Removes** | the session log directory, its projection-cache checkpoint, workspace membership, archive and pin entries, and all subagent transcripts of that chat |
| **Refuses** | a chat still attached to a live Agent — its log has an open writer, so removing it underneath is unsafe |
| **Ships as** | a local DSH profile bundle (`dsh.bundle.patch` + a browser half in `dsh.client`) |
| **Verified on** | DSH `0.2.2-rc.5`, Windows 11, Desktop profile |
| **Not verified** | rendered dialog and a real click — no browser automation was available (see [VERIFICATION.md](docs/VERIFICATION.md)) |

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
  B -->|"POST /chat-delete/delete"| C{"connection.requestRejection"}
  C -->|"401 / 403"| X["Refused before any Host work"]
  C -->|"owner peer"| D["deleteChat()"]
  D --> E["1 · archive(stopActivity)<br/>stop work, schedule follow-ups"]
  E --> F["2 · remove log directories<br/>target + subagent transcripts"]
  F --> G["3 · projection cache<br/>deleteMany(ids)"]
  G --> H["4 · registry bookkeeping<br/>detach · unarchive · unpin"]
  H --> I["200 { ok, deleted }"]
  I --> J["sessions.refresh()<br/>row disappears in place"]
```

The ordering is the design, not an implementation detail:

1. **Archive with `stopActivity` first.** That is the shipped mechanism for stopping running work (turns, subagent
   trees, owned jobs, active schedules) and for admitting archive follow-ups such as Git-worktree reclamation. It runs
   while the log still exists, so those providers can read it.
2. **Remove the stored logs.** The backend resolves each session's physical artifact, so the plugin never guesses a
   path: it asks `sessionPersistence.stat(id)` for `location.path` and removes that session's own directory.
3. **Drop the derived checkpoint.** Projection-cache records are disposable, but leaving one behind leaves a chat's
   title and stats on disk after a "permanent" delete.
4. **Clear the registry.** Workspace membership, archive set and pin set are cleaned last, best-effort. If one of those
   writes fails the transcript is already gone, and the sidebar projection already hides a session whose header is
   missing — so the UI converges on "gone" instead of breaking.

---

## Install

DSH Desktop manages its own profile, so the bundle is installed through the app or the plugin-manager tool rather than
`dsh plugin --profile desktop`:

1. **Plugins → Add plugin** and choose this directory (local path install), or
2. `plugin_manager` action `install_bundle` with this directory as the target.

Then use **⋯ → Delete permanently…** on a chat. The Host half is a route on the running Web server; the browser half
registers into the sidebar menu.

> The package is `@local/chat-delete` and marked `"private": true` on purpose: this is a profile bundle, not an npm
> package. Renaming it only changes the Loader row.

---

## How it is built

**Host half — [`index.js`](index.js).** A Cordis plugin declaring `inject: ['webServer', 'connection']`. It registers
`POST /chat-delete/delete`, applies `connection.requestRejection()` before touching anything, validates the wire body
(`application/json`, 16 KiB ceiling, session-id whitelist), and composes the purge from the existing services:
`sessionPersistence`, `workspaceRegistry`, `storageDomain`, and the in-memory `sessions` / `agents` registries.

**Browser half — [`client.js`](client.js).** A module-loader plugin that registers a row in
`sidebar.workspaces.session.menu.item` (the documented legacy seat rendered before the built-in Archive action), a
confirmation dialog in the frame-wide `shell.overlay`, and a post-delete notice. It calls the Host with a
document-relative `fetch`, which is the same carrier the shipped `open-in-app` plugin uses, then refreshes the Session
roster so the row disappears without a reload.

Why a raw route instead of a Typert Remote? A third-party bundle cannot generate the Typert schema artifacts that the
shipped `dsh-api-*` packages compile against; a fence-guarded route is the supported pattern for plugin-owned Host
operations, and it keeps the client dependency-free.

---

## Design decisions

| Decision | Alternative | Why |
|---|---|---|
| Refuse a live session | Stop the Agent, then delete | A live session owns an open log handle; the append path could rebuild the file after deletion. Refusing keeps the destructive path free of races. |
| Archive first | Delete directly | The `workspace/session-stop` and `workspace/session-archived` events are the shipped extension points for *stopping work* and *reclaiming resources*. Reusing them keeps the plugin from re-implementing job/schedule/worktree cleanup. |
| Delete logs before registry rows | Registry first | A failed log removal after detaching would leave an invisible-but-present transcript; deleting first means any later failure degrades to "hidden", never "resurrected". |
| Best-effort bookkeeping | Fail the whole delete | After the transcript is irrecoverable, a cache or membership write failure must not tell the user the delete failed. |
| No agent tool | `delete_chat` tool | Irreversible deletion is user authority. The Harness's plugin guidance keeps destructive, authority-bearing actions out of the model's tool set. |
| Trust-fenced route | Unauthenticated localhost route | The fence enforces Host/Origin trust and the browser login cookie, so a local page cannot trigger deletion by CSRF. |

More, including failure modes and the `FILE_SHARE_DELETE` question: **[docs/DESIGN.md](docs/DESIGN.md)**.

---

## Verification

Everything below was run against the installed build, not inferred from source:

```text
$ node test/delete-contract.test.mjs
chat-delete contract test: PASS
```

The contract test drives the real `deleteChat` against a fake Host context and asserts: target + subagent transcripts
are purged and unrelated sessions are untouched; a live session is refused **before** any archive, stat, cache or
bookkeeping call; an unknown id reports not-found with no disk work; archive precedes removal and removal precedes
bookkeeping.

Live checks on the running Host:

| Check | Result |
|---|---|
| `POST /chat-delete/delete` without browser auth | **401** from the connection fence |
| `POST /chat-delete/<unknown>` (no such route) | **405** from the static fallback |
| Client slot `sidebar.workspaces.session.menu.item` | occupant `chat-delete.menu`, active |
| Client slot `shell.overlay` | occupants `chat-delete.dialog`, `chat-delete.toast`, active |
| Bundle installation | `application: applied`, row `include:chat-delete` |

The 401/405 pair is what proves the route exists *and* is fenced: an unregistered POST path answers 405, so the 401 can
only come from the registered route's own first line. Full commands, environment, and the unverified remainder:
**[docs/VERIFICATION.md](docs/VERIFICATION.md)**.

---

## Limits, stated plainly

- **An open chat cannot be deleted.** Switch away first. On Windows the log is opened with `FILE_SHARE_DELETE` and the
  write lock is a kernel semaphore rather than a file lock, so removal while open is *possible* — the shipped
  session-cleaner plugin does exactly that. This bundle keeps the stricter rule because it cannot release the Host's
  in-memory `Session` object afterwards (DSH exposes no interface for that).
- **A chat whose log is already gone can still be repaired.** Deleting it again clears the stale archive, pin and
  workspace entries and the leftover projection checkpoint instead of answering "not found" — the cleanup is
  idempotent, so a half-finished earlier attempt never leaves a row that can't be removed.
- **Attachments are not removed.** Image and file blobs are content-addressed and shared between chats and forks;
  deleting them with one chat could corrupt another. Prior art with reference counting covers this.
- **Worktree reclamation is a follow-up, not a transaction.** If the archive follow-up loses its race with log removal,
  it logs a warning and the worktree directory may remain.
- **No bulk delete.** The shipped sidebar exposes only single-session seats to plugins; multi-select would require
  replacing the workspace browser rather than extending it.
- **UI verification is incomplete.** The slot registrations and Host route were verified live; the rendered dialog and
  a real click were not, because no browser automation was available in the build environment.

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
client.js                    Browser plugin: menu row, dialog, notice
cordis.patch.yml             Profile row inserted by the bundle
locale/                      Plugin Manager metadata (en, zh)
docs/DESIGN.md               Harness internals, invariants, failure modes, decision log
docs/PRIOR-ART.md            Ecosystem survey and honest positioning
docs/UPSTREAM-PROPOSAL.md    Deletion API proposal for the DSH persistence seam
docs/VERIFICATION.md         Commands, evidence, unverified remainder
test/delete-contract.test.mjs  Node contract test for the destructive path
.github/workflows/ci.yml     Syntax + contract test on every push
```

## Development

```bash
node --check index.js && node --check client.js   # syntax
node test/delete-contract.test.mjs                # contract test
```

No build step, no runtime dependencies, no bundler: the Host half is plain Node ESM and the browser half is a plain
module-loader factory.

## License

[MIT](LICENSE) © Sainandan Mannepalli
