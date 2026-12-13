# Upgrading DSH without surprises

This bundle runs inside a moving harness. This page is the checklist for a DSH upgrade: what breaks it, how the
compatibility gate reports a problem, and what the tests can and cannot catch.

The short version: a DSH upgrade only breaks this plugin when it changes a surface listed in
[§3](#3-surface-checklist), and since 1.2.0 the manifest makes that a named refusal at activation instead of a silent
`HTTP 400` at click time.

---

## 1. The gate (automatic)

`package.json` declares:

```json
"engines": { "node": ">=24", "dsh": "^0.3.0-rc.1" }
```

DSH checks this at installation and again at activation, against the **exact** running version. A mismatch does not
throw at request time; it refuses the bundle before its code runs.

| Running DSH | `^0.3.0-rc.1` | exact `0.3.0-rc.1` |
|---|---|---|
| `0.3.0-rc.1` | loads | loads |
| `0.3.0-rc.2`, `0.3.0`, `0.3.4` | loads | **refused** |
| `0.4.0` | **refused** | **refused** |

When it refuses, look in this order:

1. The launcher/console at startup — `dsh: skipping profile bundle "@local/chat-delete": <reason>` or
   `dsh: disabling profile plugin chat-delete: <reason>`.
2. The Plugins page row for the bundle.
3. `plugin_manager` action `list_bundles`: the entry's `availability`, `enabled`, and any `readOnlyReason`; an
   install/activation refusal reports an `incompatible-version` result with `runtimeVersion` and the unmet
   `requirements`.

A refusal is a **declaration** problem, not a code problem. Widen `engines.dsh` only after you have satisfied yourself
the release still runs the plugin — never grant a version exemption as a substitute for that check.

The manifest is read live from the `link:` into this repository, so editing `engines.dsh` takes effect on the next Host
start with no reinstall.

---

## 2. What the gate does **not** cover

- **Release-candidate churn inside the range.** `0.3.0-rc.2` satisfies `^0.3.0-rc.1`, and RCs are not semver-stable.
  During the RC phase, prefer the exact pin ([§5](#5-two-pinning-policies)).
- **A renamed client slot in a compatible release.** The bundle loads, nothing errors, and the menu row simply
  disappears. `engines.dsh` cannot see slot names.
- **Same name, changed semantics.** A service member that still exists but returns a different shape passes the gate
  and passes the tests (they stub the services). Only a load plus a real click catches it.
- **The opposite error:** a stale range that excludes a release which would actually work. That is a false refusal —
  widen it — but it is the safe direction to be wrong in.

---

## 3. Surface checklist

Everything this bundle consumes from DSH. Scan the release notes for these names before upgrading.

### Host half (`index.js`)

| Surface | Used for | Symptom if removed |
|---|---|---|
| `ctx.effect(callback, label)` | route lifetime, reconciliation timer | fiber fails at mount |
| `webServer.register({ kind, path, auth, handler })` | both routes | fiber fails, or routes 404 |
| route `auth: 'required'` + `webserver/authorize` admission | the trust fence | route refused / unreachable |
| `sessionPersistence.stat(id)` → `location.path` | which directory to remove | delete answers `500 chat-delete/unreadable` |
| `sessionPersistence.list()` → `header.id`, `header.parentSession` | subagent transcript targets | only the parent transcript is removed |
| `workspaceRegistry.archivedSessionIds`, `.pinnedSessionIds` | row bookkeeping, bulk report | stale rows; bulk action lists ghosts |
| `workspaceRegistry.archiveSession(id, { stopActivity })`, `.unarchiveSession`, `.unpinSession` | hide a resident row, clear references | rows reappear / stay pinned |
| `workspaceRegistry.list()` → `sessionIds`; `workspace.detachSession(id)` | workspace membership | rows reappear under a workspace |
| `storageDomain.get('session_projcache').table('sessions')` → `keys()`, `deleteMany()` | derived checkpoint cleanup | leftover titles/stats after a delete |
| `sessions.get(id)`, `sessions.list()`, `session.snapshotEvents()` | resident-ghost detection | ghosts stay visible or are wrongly hidden |
| `agents.get(id)` → `status`, `.cancel({ kind: 'user' })` | stop a running turn, bounded settle | delete blocks or refuses |
| event `api-session/removed` | tell every window to drop the row | deleted rows linger until a roster refresh |

### Client half (`client.js`)

| Surface | Used for | Symptom if removed |
|---|---|---|
| `window.__ModuleLoader__.load({ id, factory })` | module entry | browser half never loads |
| `ctx.slots.inject` / `ctx.slots.register` | every contribution | no menu row / dialogs |
| slots `sidebar.workspaces.session.menu.item`, `sidebar.footer.action`, `shell.overlay` | seats | that one surface silently disappears |
| `@deepseek-ai/dsh-client-ui-primitives` → `MenuItemButton`, `Modal`, `Button` | chrome | degraded but working (fallbacks exist) |
| `ctx.locale.register(ns, { en, zh })`, `ctx.locale.bind(ns)` | copy | raw keys in the UI |
| `ctx.get('uiWorkspace').archiveSession(id, { stopActivity })` | archive before delete | delete still works; selection/follow-ups skipped |
| document-relative `fetch('chat-delete/delete')` | the Host call | dialogs report a fetch failure |

---

## 4. Upgrade procedure

**Before updating**

1. Read the upgrade guides for the names in [§3](#3-surface-checklist). The installed package ships them at
   `docs/upgrade-guide/README.md` inside the `@deepseek-ai/dsh` package — in Desktop,
   `app.asar/dsh/node_modules/@deepseek-ai/dsh/docs/`, readable through DSH's file tools but **not** by native `cat`.
   Each `## v<T>` section lists what changes when leaving `vT`, so read every section between your old version and the
   new one. The index is long: search it for the surface names rather than reading it top to bottom.
2. Pick a pin policy ([§5](#5-two-pinning-policies)).

> **Worked example.** The change that broke this bundle is documented there:
> `v0.2.2-rc.2/connection-page-peer/guide.md` states that Connection removes `requestRejection`, that WebServer
> registrations take `auth: 'anonymous' | 'required' | 'deny'` (default `required`) instead, and that `admit` replaces
> `requestRejection` for explicit checks. One search of the index for `requestRejection` would have flagged this bundle
> before 0.3.0 shipped.

**After updating**

3. Start DSH. A linked Host half is **not** hot-reloaded by profile HMR — editing the repository requires a restart (or
   a bundle off/on) before the running process uses it. See [VERIFICATION.md](VERIFICATION.md) §1b.
4. Check the bundle row for a refusal ([§1](#1-the-gate-automatic)).
5. Smoke test in the UI, in this order:
   - **Delete permanently…** on a throwaway chat → row disappears, no error dialog.
   - `POST /chat-delete/archived` is reached by the bulk action (the foot icon appears only when an archived chat still
     exists).
   - Optional: delete the chat you have open, which also exercises stop-and-settle.

**If it broke**

6. Classify, then act:
   - *Refused at startup* → the requirement is stale or the release really moved a surface. Answer that question first.
   - *Loads but a click fails* → note the status. An **empty** `400` means a handler threw before writing a response
     (that is exactly how the 0.3.0 removal presented); a `401` from a CLI `curl` is the fence working, not a bug.
   - *Loads but a surface vanished* → client slot rename; inspect the live slot tree rather than guessing.

---

## 5. Two pinning policies

| | `^0.3.0-rc.1` (current) | `0.3.0-rc.1` (exact) |
|---|---|---|
| 0.3.x releases | load automatically | refused until you widen it |
| 0.4.0 | refused | refused |
| Effort per upgrade | only when refused | once per DSH release |
| Best for | steady state | the RC phase, or when you want a forced review |

Both are one line in `package.json`. Exact pinning is the paranoid option: it converts "probably fine" into "verified
by hand", at the cost of a manifest edit per DSH release.

---

## 6. Where the tests stop

```bash
node test/delete-contract.test.mjs
node test/route-contract.test.mjs
```

Both mount the plugin against **fake service objects**. They pin this plugin's own behaviour — purge ordering, the
settle window, the wire statuses, the resident-ghost rules — and the route test additionally proves `apply()` mounts
with no `connection` service. They **cannot** detect that DSH removed a member, because they supply whatever member
the code asks for.

Real drift is detected by exactly three things: the `engines.dsh` gate, a successful load, and one delete through the
UI. Treat the click in step 5 as part of the upgrade, not an optional extra.

---

## 7. Failure signatures

| You see | It means | Do |
|---|---|---|
| Bundle skipped / row disabled with a reason | `engines.dsh` does not accept the running version | verify, then widen ([§1](#1-the-gate-automatic)) |
| Fiber failed at startup | import-time error or a missing injected service | read the startup error; `inject` needs the service name |
| Empty `HTTP 400` from a route | a handler threw before writing a response | the removed-member failure mode; check the API the handler names |
| `401` from `curl` / PowerShell with no browser | the trust fence rejected an unauthenticated request | expected — test with the fence in mind |
| `404` JSON `chat-delete/not-found` | the fence passed and the handler ran; the id is unknown | proves the route is healthy |
| Menu row gone, route fine | a client slot was renamed, or the browser half failed to load | check the browser console, then inspect the live slot tree |
| Rows reappear after deleting | resident Sessions; the archive filter entry was not kept | restart to drop the Session; check `api-session/removed` handling |

---

## 8. Keeping this page honest

When you port to a new DSH version, update in the same commit:

- `engines.dsh` and the version table in [§1](#1-the-gate-automatic) / [§5](#5-two-pinning-policies);
- the surface table in [§3](#3-surface-checklist), if a dependency was added or dropped;
- [VERIFICATION.md](VERIFICATION.md) with what was actually re-run;
- [CHANGELOG.md](../CHANGELOG.md) with the break and the fix.
