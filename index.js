/**
 * Chat deletion (Host half): a permanent-delete operation for stored Sessions.
 *
 * The shipped Harness archives chats but never removes their logs, so this
 * bundle adds one authenticated Host route that purges a Session's stored log
 * directory, its derived projection checkpoint, and its workspace bookkeeping
 * (membership, archive set, pin set).
 *
 * A Session that is merely loaded is deletable: deleting is the confirmation,
 * so any turn it still runs is stopped the way the user's own stop does and the
 * delete waits, bounded, for it to settle. Only a turn that refuses to settle
 * refuses the delete, because its log writer is then still live.
 *
 * Order matters. Running turns are stopped first, then the target is archived
 * with `stopActivity` so the shipped providers schedule their archive follow-ups
 * (background jobs, schedules, worktrees) while the log is still readable. Only
 * then are the log directories removed, the projection cache row deleted, and
 * the registry bookkeeping cleared. Deleting the log first would also hide the
 * row — the workspace projection filters Sessions whose header is gone — so a
 * partial failure still converges on "the chat is gone".
 */

import { rm } from 'node:fs/promises'
import { dirname, isAbsolute, parse } from 'node:path'

export const name = 'chat-delete'

/** The web-server route carrier and the connection trust fence. */
export const inject = ['webServer', 'connection']

/** Absolute route path; the browser addresses the document-relative form. */
const ROUTE_PATH = '/chat-delete/delete'

/** Delete requests are tiny JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 16 * 1024

/** Stored Session ids are path segments already; accept only that shape. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/** A descendant walk cannot be unbounded. */
const MAX_TARGETS = 500

/**
 * How long a delete waits for stopped turns to leave `running` before it
 * refuses. A turn cancelled by `agent.cancel` settles its current step first,
 * which is bounded by the provider stream, not by us.
 */
const RUNNING_GRACE_MS = 8000

/** Poll interval while waiting for a stopped turn to settle. */
const RUNNING_POLL_MS = 200

/** A refusal the client can explain, with the HTTP status that carries it. */
class DeleteError extends Error {
  /**
   * @param {number} status - HTTP status for the response.
   * @param {string} code - machine-readable reason the client maps to copy.
   * @param {string} message - diagnostic text.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
    this.code = code
  }
}

/** JSON response (no-store: deletion outcomes are live facts). */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** 405 with the route's one supported method. */
function sendMethodNotAllowed(res) {
  res.statusCode = 405
  res.setHeader('allow', 'POST')
  res.end()
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling (stream drained). */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Validate one delete body at the wire: a JSON object with one string session id. */
function parseDeleteBody(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    // A non-JSON body is exactly the unusable case.
    return null
  }
  if (typeof body !== 'object' || body === null) return null
  const { sessionId } = body
  return typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? { sessionId } : null
}

/**
 * Whether this Session's own Agent is inside a turn right now.
 *
 * A loaded Session is not the same thing as an open chat: the Host keeps the
 * Session object and its Agent resident after the operator switches away, and
 * the shipped archive path treats a turn — not residency — as the thing that
 * blocks a lifecycle change (`workspace/session-activity` answers the `turn`
 * family only while the Agent's status is `running`). Deletion follows the same
 * rule so a chat that merely finished loading is deletable.
 */
function isRunning(ctx, sessionId) {
  return ctx.get('agents')?.get(sessionId)?.status === 'running'
}

/**
 * Stop every running target the way the shipped archive flow does: the user's
 * own stop, `agent.cancel({ kind: 'user' })`, which also discards queued inbox
 * input. Nothing is awaited to settlement here; {@link settleRunning} waits.
 */
function cancelRunning(ctx, targets) {
  const agents = ctx.get('agents')
  if (agents === undefined) return
  for (const id of targets) {
    const agent = agents.get(id)
    if (agent?.status !== 'running') continue
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      // A turn that refused the stop is reported by settleRunning rather than
      // failing here with a different error.
      ctx.logger.warn(`chat-delete: stopping '${id}' failed: ${String(error)}`)
    }
  }
}

/**
 * Wait, bounded, for stopped turns to leave `running`.
 * @param ctx - Host context.
 * @param targets - the Session ids being deleted.
 * @param graceMs - how long to wait before giving up.
 * @param pollMs - polling interval.
 * @returns the ids still running when the grace expired (empty when settled).
 */
async function settleRunning(ctx, targets, graceMs, pollMs = RUNNING_POLL_MS) {
  const deadline = Date.now() + graceMs
  for (;;) {
    const running = targets.filter(id => isRunning(ctx, id))
    if (running.length === 0) return []
    if (Date.now() >= deadline) return running
    await new Promise(resolve => { setTimeout(resolve, pollMs) })
  }
}

/**
 * The target Session plus every subagent Session descended from it.
 * @param {string} rootId - the chat being deleted.
 * @param {readonly {id: string, parentSession?: string}[]} headers - stored Session headers.
 * @returns the ids to purge, parents before children.
 */
function deletionTargets(rootId, headers) {
  const childrenOf = new Map()
  for (const header of headers) {
    const parent = header.parentSession
    if (parent === undefined) continue
    const children = childrenOf.get(parent)
    if (children === undefined) childrenOf.set(parent, [header.id])
    else children.push(header.id)
  }
  const targets = [rootId]
  const seen = new Set(targets)
  for (let index = 0; index < targets.length && targets.length < MAX_TARGETS; index += 1) {
    for (const child of childrenOf.get(targets[index]) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      targets.push(child)
    }
  }
  return targets
}

/**
 * The durable registry references to one Session, as this service exposes them.
 * Membership is read through the entity projection, which filters Sessions
 * without a readable header; bookkeeping therefore detaches unconditionally
 * rather than trusting this list alone.
 * @param {object|undefined} registry - the workspace registry, when mounted.
 * @param {string} sessionId - the Session being deleted.
 * @returns whether the id is archived or pinned, and which workspaces project it.
 */
function registryReferences(registry, sessionId) {
  if (registry === undefined) return { archived: false, pinned: false, workspaces: [] }
  return {
    archived: registry.archivedSessionIds.includes(sessionId),
    pinned: registry.pinnedSessionIds.includes(sessionId),
    workspaces: registry.list().filter(workspace => workspace.sessionIds.includes(sessionId)),
  }
}

/**
 * Permanently delete one stored Session and its subagent transcripts.
 *
 * Phases, in order:
 * 1. Stop every target that is inside a turn, the way the archive flow does,
 *    and wait (bounded) for those turns to settle. Only a turn that refuses to
 *    settle still refuses the delete.
 * 2. Archive the target with `stopActivity`, which lets the shipped providers
 *    schedule their archive follow-ups first.
 * 3. Remove every target's stored log directory from disk.
 * 4. Delete the derived projection-cache records.
 * 5. Clear workspace membership, the archive set, and the pin set.
 *
 * A loaded Session is not an open chat: the Host keeps Session and Agent
 * objects resident after the operator switches away, so residency alone must
 * not block deletion. `running` is the shipped lifecycle signal (see
 * `workspace/session-activity` in the Agent package) and the one used here.
 *
 * The operation is idempotent from the bookkeeping side: when the stored log is
 * already gone (deleted out of band, or by an earlier attempt that failed after
 * removal) but the id is still archived, pinned, or accounted, phases 4–5 still
 * run. That is how a stuck row is repaired instead of answered with 404.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - the chat to delete.
 * @param {{runningGraceMs?: number}} [options] - test seam for the settle wait.
 * @returns the removed directories, every purged Session id, how many turns were
 *   stopped, and whether the log was already absent.
 */
async function deleteChat(ctx, sessionId, options = {}) {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new DeleteError(503, 'chat-delete/unavailable', 'Session storage is not mounted in this profile.')
  }
  const registry = ctx.get('workspaceRegistry')
  const references = registryReferences(registry, sessionId)
  const snapshot = await persistence.stat(sessionId)

  if (snapshot === undefined
    && !references.archived
    && !references.pinned
    && references.workspaces.length === 0) {
    throw new DeleteError(404, 'chat-delete/not-found', `Session '${sessionId}' does not exist.`)
  }

  const targets = snapshot === undefined
    ? [sessionId]
    : deletionTargets(sessionId, (await persistence.list()).map(entry => entry.header))

  const stopped = targets.filter(id => isRunning(ctx, id))
  if (stopped.length > 0) {
    // Deleting is the confirmation: stop what the chat was doing instead of
    // asking the operator to press Stop first.
    cancelRunning(ctx, stopped)
    const stillRunning = await settleRunning(
      ctx,
      stopped,
      options.runningGraceMs ?? RUNNING_GRACE_MS,
    )
    if (stillRunning.length > 0) {
      throw new DeleteError(
        409,
        'chat-delete/running',
        `Session '${sessionId}' is still finishing a response (${stillRunning.join(', ')}). Stop it, then delete the chat.`,
      )
    }
  }

  if (snapshot !== undefined && !references.archived && registry !== undefined) {
    // Schedules archive follow-ups (jobs, schedules, worktrees) while the log
    // is still readable. Archive is a courtesy to the shipped providers: the
    // turns are already stopped, so a refusal here must not block a delete the
    // user already confirmed.
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      ctx.logger.warn(`chat-delete: archiving '${sessionId}' before deletion failed: ${String(error)}`)
    }
  }

  const removed = []
  for (const id of targets) {
    let entry
    try {
      entry = await persistence.stat(id)
    } catch (error) {
      throw new DeleteError(500, 'chat-delete/unreadable', `Session '${id}' could not be inspected: ${String(error)}`)
    }
    const path = entry?.location?.path
    if (path === undefined) continue
    const directory = dirname(path)
    // The backend owns this location; refuse anything that is not a real
    // per-Session directory so a surprising artifact path cannot delete a parent.
    if (!isAbsolute(directory) || parse(directory).root === directory) {
      throw new DeleteError(500, 'chat-delete/unsafe-path', `Refusing to remove '${directory}'.`)
    }
    try {
      await rm(directory, { recursive: true, force: true })
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        throw new DeleteError(
          409,
          'chat-delete/locked',
          `The log for '${id}' is locked by another process. Close the chat (or any other DSH window using it), then retry.`,
        )
      }
      throw new DeleteError(500, 'chat-delete/remove-failed', `Removing '${directory}' failed: ${String(error)}`)
    }
    removed.push(directory)
  }

  const domain = ctx.get('storageDomain')?.get('session_projcache')
  if (domain !== undefined) {
    try {
      await domain.table('sessions').deleteMany(targets)
    } catch (error) {
      // Derived cache records are disposable; a stale one costs a tail replay.
      ctx.logger.warn(`chat-delete: projection cache cleanup failed for '${sessionId}': ${String(error)}`)
    }
  }

  if (registry !== undefined) {
    // The rows are already gone from disk, so the projection hides them even
    // when one of these bookkeeping writes fails; log rather than fail the
    // user's delete after the transcript is unrecoverable.
    for (const workspace of registry.list()) {
      for (const id of targets) {
        // Idempotent: a chat this workspace never accounted resolves without
        // writing, so a stale durable id is pruned even when the log listing
        // already hid it.
        try {
          await workspace.detachSession(id)
        } catch (error) {
          ctx.logger.warn(`chat-delete: detaching '${id}' from workspace '${workspace.id}' failed: ${String(error)}`)
        }
      }
    }
    for (const id of targets) {
      if (registry.archivedSessionIds.includes(id)) {
        try {
          await registry.unarchiveSession(id)
        } catch (error) {
          ctx.logger.warn(`chat-delete: clearing the archive entry for '${id}' failed: ${String(error)}`)
        }
      }
      if (registry.pinnedSessionIds.includes(id)) {
        try {
          await registry.unpinSession(id)
        } catch (error) {
          ctx.logger.warn(`chat-delete: clearing the pin entry for '${id}' failed: ${String(error)}`)
        }
      }
    }
  }

  return { removed, targets, stopped: stopped.length, alreadyGone: snapshot === undefined }
}

// Exported for the bundle's own contract test; the Loader ignores extra names.
export { deleteChat }

/** Register the delete route behind the connection trust fence. */
export function apply(ctx) {
  /** Answer an untrusted cross-site request; true when the request was rejected. */
  const rejected = (req, res) => {
    const rejection = ctx.connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res)
        return
      }
      const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
      if (essence !== 'application/json') {
        sendJson(res, 415, { code: 'chat-delete/media-type', message: 'content-type must be application/json' })
        return
      }
      let text
      try {
        text = await readBoundedBody(req)
      } catch {
        sendJson(res, 400, { code: 'chat-delete/bad-request', message: 'request body unreadable' })
        return
      }
      if (text === null) {
        sendJson(res, 413, { code: 'chat-delete/too-large', message: 'request body is too large' })
        return
      }
      const body = parseDeleteBody(text)
      if (body === null) {
        sendJson(res, 400, { code: 'chat-delete/bad-request', message: 'body must be JSON with a string "sessionId"' })
        return
      }
      try {
        const result = await deleteChat(ctx, body.sessionId)
        ctx.logger.info(
          `chat-delete: removed ${String(result.removed.length)} log director`
          + `${result.removed.length === 1 ? 'y' : 'ies'} and cleared ${String(result.targets.length)} session id(s) `
          + `for '${body.sessionId}'`
          + `${result.stopped > 0 ? `, stopping ${String(result.stopped)} running turn(s)` : ''}`
          + `${result.alreadyGone ? ' (log was already gone)' : ''}`,
        )
        sendJson(res, 200, {
          ok: true,
          deleted: result.removed.length,
          cleared: result.targets.length,
          stopped: result.stopped,
          alreadyGone: result.alreadyGone,
        })
      } catch (error) {
        if (error instanceof DeleteError) {
          sendJson(res, error.status, { code: error.code, message: error.message })
          return
        }
        ctx.logger.warn(`chat-delete: deleting '${body.sessionId}' failed: ${String(error)}`)
        sendJson(res, 500, { code: 'chat-delete/failed', message: String(error instanceof Error ? error.message : error) })
      }
    },
  }), `chat-delete: POST ${ROUTE_PATH}`)
}
