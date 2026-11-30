# Prior art

The capability this repository implements already exists in the DSH plugin ecosystem, several times over. This document
surveys the implementations I found while scoping the work, states what each does better, and defines what this
repository is actually claiming.

Surveyed 2026-11-30. Plugin behaviour below is as *described by their own pages*; I did not audit their code.

| Plugin | Distribution | Beyond this repo | Trade-off |
|---|---|---|---|
| [dsh-plugin-session-cleaner](https://www.dshplugin.store/plugin/gcggcg/dsh-plugin-session-cleaner) | npm `@estelle-ge/...`, MIT | Stops a running Agent (≤ 8 s) then deletes; deletes **opened** sessions; notifies every connected browser; sidebar archive-visibility switch; 44 host tests + 11 Playwright E2E | Also takes over the built-in archive filter while enabled; injects into the panel list's DOM for its switch |
| [dsh-delete-chat](https://www.dshplugin.store/plugin/abangbang/dsh-delete-chat) | plugin store | **Trash-first**: renames the session directory into `~/.dsh/session-trash`, sidebar Trash page to restore or purge, plus a CLI | Deletion is deferred until purge; trash needs its own lifecycle |
| [dsh-session-delete](https://github.com/biezhixiwodainiwanzhangba/dsh-session-delete) | GitHub | Per-category checkboxes and **backup before delete**: log, projection cache, **attachments**, spill temp files; shared-attachment protection by reference scan | Much larger surface; backup storage to manage |
| [dsh-purge-session](https://github.com/dinhdev666/dsh-purge-session) | GitHub | TypeScript, 9 UI languages, MIT; also clears in-memory entries; one sidebar action **plus two agent tools** | Agent-callable destructive tool is a policy choice, not a defect — but a wider attack surface |
| [dsh-session-management](https://www.dshplugin.store/plugin/cokiscarazo-rgb/dsh-session-management) | plugin store | Settings-page management: archive/unarchive, real delete, **bulk** export and archive | Heavier UI; centred on management rather than the row menu |

Ecosystem context: roughly [250 community plugins](https://dshbase.com/zh/plugins/dsh-plugins/) are catalogued across
independent directories, the [dshplugin.store](https://www.dshplugin.store), and the GitHub
[`dsh-plugin` topic](https://github.com/topics/dsh-plugin).

## What is genuinely hard here

Reading the prior art made the engineering problem clearer than my first attempt did:

- **The file is not the hard part.** The log directory is a `rm`. Any implementation reproduces that in an afternoon.
- **The seams are the hard part.** Workspace accounting, archive/pin sets, projection checkpoints, live in-memory
  Sessions, subagent descendants, and the "who stops the running work" question each belong to a different owner.
- **The Windows locking story is counter-intuitive.** DSH's backend documents a named kernel semaphore instead of a
  file lock on Windows; a third-party plugin reports the log is opened with `FILE_SHARE_DELETE`, so an open session's
  directory can be removed while the app still holds the Session object. The interesting failure is therefore not the
  file but the stale in-memory object.
- **Every plugin re-solves the same composition**, because the harness has no `removeSession` contract.

## What this repository claims — and does not

It does **not** claim to be the best daily driver. For real use, `dsh-delete-chat` (trash-first safety, restorable
deletions) or `dsh-session-delete` (attachment reference counting, per-category selection) are ahead, and both solve
the same "stop what is running, then delete" problem this plugin now shares.

It claims three things:

1. **A readable, contract-first reference.** One route, one slot, no DOM injection, no internal-storage editing, no
   runtime dependencies — small enough to review end to end before trusting it with your history.
2. **An explicit reasoning trail.** [`DESIGN.md`](DESIGN.md) records which invariant each step protects and why the
   ordering is the design; [`VERIFICATION.md`](VERIFICATION.md) records what was and was not proved.
3. **An upstream argument.** [`UPSTREAM-PROPOSAL.md`](UPSTREAM-PROPOSAL.md) turns the fact that five plugins solve this
   in five incompatible ways into a proposal for the layer that should own it.

If the point of a portfolio repository is to show how someone reasons about an unfamiliar system, the survey and the
proposal are more informative than another working `rm`.
