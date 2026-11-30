// Contract test for the destructive path: deleteChat over a fake Host context.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteChat, reconcileStaleReferences } from '../index.js'

const root = mkdtempSync(join(tmpdir(), 'chat-delete-test-'))
const calls = []

/** One stored Session fixture: a directory with a log file and a header. */
function makeSession(id, parentSession) {
  const directory = join(root, id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'session.v4.jsonl.zstd'), 'log')
  return { header: { id, version: 4, createdAt: 1, cwd: root, ...(parentSession ? { parentSession } : {}) }, directory }
}

// 1. The happy path purges the target, its subagent descendants, and nothing else.
const target = makeSession('session-target', undefined)
const child = makeSession('session-child', 'session-target')
const grandchild = makeSession('session-grandchild', 'session-child')
// An unrelated chat that must survive every case until the ordering case.
const unrelated = makeSession('session-other', undefined)
// A chat whose project belongs to no workspace: shown in the sidebar but
// accounted for by nobody. This is the "ungrouped chat" shape.
const ungrouped = makeSession('session-ungrouped', undefined)
// A chat whose Agent is still resident (loaded) but idle: the Host keeps
// Sessions and Agents after the operator switches away, and that must not
// block a delete.
const idle = makeSession('session-idle', undefined)
// A chat that is running a turn, but whose cancellation settles promptly.
const quick = makeSession('session-quick', undefined)
// A chat whose running turn refuses to settle inside the grace window.
const stubborn = makeSession('session-stubborn', undefined)
// A parent whose subagent keeps running past the grace window.
const runawayParent = makeSession('session-runaway-parent', undefined)
const runawayChild = makeSession('session-runaway-child', 'session-runaway-parent')

const fixtures = [target, child, grandchild, unrelated, ungrouped, idle, quick, stubborn, runawayParent, runawayChild]

/**
 * Build a fake Host context over the fixtures.
 * @param {object} options
 * @param {string[]} options.running - ids whose Agent is inside a turn.
 * @param {string[]} options.resident - ids whose Agent is loaded but idle.
 * @param {string[]} options.stored - ids with a resident Session but no Agent.
 * @param {string[]} options.stubborn - running ids that ignore cancellation.
 * @param {string[]} options.archived - ids in the registry's archive set.
 * @param {string[]} options.pinned - ids in the registry's pin set.
 * @param {object[]} options.workspaces - workspaces the registry lists.
 */
function fakeContext({
  running = [], resident = [], stored = [], stubborn: unmovable = [], archived = [], pinned = [], workspaces = [],
  events = [], cacheKeys: initialCacheKeys = [],
} = {}) {
  const headers = fixtures.map(entry => entry.header)
  const byId = new Map(fixtures.map(entry => [entry.header.id, entry]))
  const state = { archived: [...archived], pinned: [...pinned], cache: [...initialCacheKeys] }
  const statuses = new Map([...running.map(id => [id, 'running']), ...resident.map(id => [id, 'idle'])])
  const liveIds = new Set([...statuses.keys(), ...stored])
  const agentOf = (id) => {
    if (!statuses.has(id)) return undefined
    return {
      get status() { return statuses.get(id) },
      cancel() {
        calls.push(['cancel', id])
        if (!unmovable.includes(id)) statuses.set(id, 'idle')
      },
    }
  }
  const sessionOf = (id) => ({
    id,
    snapshotEvents: () => Array.from({ length: events.includes(id) ? 2 : 0 }, () => ({})),
  })
  const ctx = {
    logger: { info: () => {}, warn: (message) => calls.push(['warn', message]) },
    emit(name, id) { calls.push(['emit', name, id]) },
    get(name) {
      if (name === 'agents') return { get: agentOf }
      if (name === 'sessions') {
        return {
          get: id => (liveIds.has(id) ? sessionOf(id) : undefined),
          list: () => [...liveIds].map(sessionOf),
        }
      }
      if (name === 'sessionPersistence') {
        return {
          async stat(id) {
            const entry = byId.get(id)
            calls.push(['stat', id])
            return entry === undefined ? undefined : {
              header: entry.header,
              location: { kind: 'jsonl', path: join(entry.directory, 'session.v4.jsonl.zstd') },
            }
          },
          async list() { return headers.map(header => ({ header })) },
        }
      }
      if (name === 'workspaceRegistry') {
        return {
          get archivedSessionIds() { return state.archived },
          get pinnedSessionIds() { return state.pinned },
          async archiveSession(id) { calls.push(['archive', id]); state.archived.push(id) },
          async unarchiveSession(id) {
            calls.push(['unarchive', id])
            state.archived = state.archived.filter(value => value !== id)
          },
          async unpinSession(id) {
            calls.push(['unpin', id])
            state.pinned = state.pinned.filter(value => value !== id)
          },
          list() { return workspaces },
        }
      }
      if (name === 'storageDomain') {
        return {
          get(domainName) {
            assert.equal(domainName, 'session_projcache')
            return {
              table(tableName) {
                assert.equal(tableName, 'sessions')
                return {
                  * keys() { yield* state.cache },
                  async deleteMany(keys) {
                    calls.push(['cache', ...keys])
                    const present = keys.filter(key => state.cache.includes(key))
                    state.cache = state.cache.filter(key => !keys.includes(key))
                    return present.length
                  },
                }
              },
            }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, state }
}

const destructiveCalls = (list) => list.filter(call =>
  ['archive', 'cache', 'detach', 'unarchive', 'unpin'].includes(call[0]))

// 1. A stored chat and its subagent transcripts are purged; descendants are
//    included, an unrelated chat is untouched, and an already-archived target is
//    not archived again.
{
  calls.length = 0
  const detached = []
  const workspace = {
    id: 'ws-1',
    sessionIds: ['session-target', 'session-other'],
    async detachSession(id) { calls.push(['detach', id]); detached.push(id) },
  }
  const { ctx, state } = fakeContext({ workspaces: [workspace], archived: ['session-target'] })
  const result = await deleteChat(ctx, 'session-target')

  assert.equal(result.stopped, 0, 'nothing was running')
  assert.deepEqual([...result.targets].sort(), ['session-child', 'session-grandchild', 'session-target'])
  for (const entry of [target, child, grandchild]) {
    assert.equal(existsSync(entry.directory), false, `${entry.header.id} directory removed`)
  }
  assert.equal(existsSync(unrelated.directory), true, 'unrelated session untouched')
  assert.deepEqual(detached.sort(), ['session-child', 'session-grandchild', 'session-target'],
    'every purged chat is detached; unrelated ids are untouched')
  assert.deepEqual(calls.filter(call => call[0] === 'cache')[0].slice(1).sort(),
    ['session-child', 'session-grandchild', 'session-target'])
  assert.equal(state.archived.includes('session-target'), false, 'archive entry cleared')
  assert.deepEqual(
    calls.filter(call => call[0] === 'emit').map(call => call[2]).sort(),
    ['session-child', 'session-grandchild', 'session-target'],
    'every purged chat is announced to connected browsers')
  assert.ok(calls.filter(call => call[0] === 'emit').every(call => call[1] === 'api-session/removed'),
    'the announcement uses the shipped removal relay')
  const order = calls.map(call => call[0])
  assert.equal(order.includes('archive'), false, 'an already-archived chat is not archived again')
  assert.ok(order.indexOf('stat') < order.indexOf('cache'), 'log removal precedes cache cleanup')
  assert.ok(order.indexOf('cache') < order.indexOf('detach'), 'cache cleanup precedes bookkeeping')
}

// 2. A resident (loaded, idle) Agent is not a blocker: switching away from a
//    chat leaves its Session loaded, and that must not refuse the delete. The
//    row cannot be unloaded, so it is hidden behind the archive filter instead
//    of reappearing in Ungrouped.
{
  calls.length = 0
  const { ctx, state } = fakeContext({ resident: ['session-idle'] })
  const result = await deleteChat(ctx, 'session-idle')

  assert.equal(result.stopped, 0)
  assert.deepEqual(result.hidden, ['session-idle'], 'a resident row is reported as hidden')
  assert.equal(existsSync(idle.directory), false, 'the idle chat is deleted')
  assert.deepEqual(calls.filter(call => call[0] === 'cancel'), [],
    'an idle Agent is never interrupted')
  assert.equal(state.archived.includes('session-idle'), true,
    'the resident row stays in the archive set so the sidebar hides it')
}

// 3. A running turn is stopped first (the delete is the confirmation), and the
//    delete proceeds once the turn settles.
{
  calls.length = 0
  const { ctx } = fakeContext({ running: ['session-quick'] })
  const result = await deleteChat(ctx, 'session-quick', { runningGraceMs: 0 })

  assert.equal(result.stopped, 1)
  assert.deepEqual(result.hidden, ['session-quick'])
  assert.equal(existsSync(quick.directory), false)
  assert.deepEqual(calls.filter(call => call[0] === 'cancel').map(call => call[1]), ['session-quick'])
}

// 4. A turn that does not settle inside the grace window refuses the delete
//    before anything is archived, removed, or forgotten.
{
  calls.length = 0
  const { ctx } = fakeContext({ running: ['session-stubborn'], stubborn: ['session-stubborn'] })
  await assert.rejects(() => deleteChat(ctx, 'session-stubborn', { runningGraceMs: 0 }), (error) => {
    assert.equal(error.code, 'chat-delete/running')
    assert.equal(error.status, 409)
    return true
  })
  assert.equal(existsSync(stubborn.directory), true, 'the log survives the refusal')
  assert.deepEqual(destructiveCalls(calls), [], 'no archive, cache, or bookkeeping work')
  assert.deepEqual(calls.filter(call => call[0] === 'emit'), [], 'no removal announcement on a refusal')
}

// 5. The same rule covers a running subagent transcript.
{
  calls.length = 0
  const { ctx } = fakeContext({ running: ['session-runaway-child'], stubborn: ['session-runaway-child'] })
  await assert.rejects(() => deleteChat(ctx, 'session-runaway-parent', { runningGraceMs: 0 }), (error) => {
    assert.equal(error.code, 'chat-delete/running')
    assert.match(error.message, /session-runaway-child/u)
    return true
  })
  assert.equal(existsSync(runawayParent.directory), true)
  assert.equal(existsSync(runawayChild.directory), true)
}

// 6. An ungrouped chat — accounted for by no workspace — is deleted: the log
//    goes, the courtesy archive is rolled back, and the idempotent detach is
//    still attempted for every workspace.
{
  calls.length = 0
  const workspace = {
    id: 'ws-1',
    sessionIds: ['session-other'],
    async detachSession(id) { calls.push(['detach', id]) },
  }
  const { ctx } = fakeContext({ workspaces: [workspace] })
  const result = await deleteChat(ctx, 'session-ungrouped')

  assert.equal(result.alreadyGone, false, 'the log existed, so this is not a repair')
  assert.deepEqual(result.targets, ['session-ungrouped'])
  assert.deepEqual(result.hidden, [], 'nothing is resident, so nothing is hidden')
  assert.equal(existsSync(ungrouped.directory), false, 'the ungrouped log is removed')
  assert.equal(existsSync(unrelated.directory), true, 'an unrelated chat is untouched')
  assert.deepEqual(calls.filter(call => call[0] === 'unarchive').map(call => call[1]), ['session-ungrouped'],
    'the courtesy archive entry is cleared again after the log is gone')
  assert.deepEqual(calls.filter(call => call[0] === 'unpin'), [],
    'an ungrouped chat was never pinned')
  assert.deepEqual(calls.filter(call => call[0] === 'archive').map(call => call[1]), ['session-ungrouped'],
    'the courtesy archive still stops activity before removal')
  assert.deepEqual(calls.filter(call => call[0] === 'cache').map(call => call[1]), ['session-ungrouped'])
  assert.ok(calls.some(call => call[0] === 'detach' && call[1] === 'session-ungrouped'),
    'detach is attempted so a stale workspace entry is pruned')
}

// 7. An orphaned reference is repaired: the log is already gone, but the id is
//    still archived, so the delete clears the durable references instead of
//    answering 404 and leaving the chat stuck forever.
{
  calls.length = 0
  const workspace = {
    id: 'ws-1',
    sessionIds: ['session-target', 'session-other'],
    async detachSession(id) { calls.push(['detach', id]) },
  }
  const { ctx, state } = fakeContext({ archived: ['session-ghost'], workspaces: [workspace] })
  const result = await deleteChat(ctx, 'session-ghost')
  assert.equal(result.alreadyGone, true)
  assert.deepEqual(result.targets, ['session-ghost'])
  assert.equal(state.archived.includes('session-ghost'), false, 'stale archive entry cleared')
  assert.deepEqual(calls.filter(call => call[0] === 'cache').map(call => call[1]), ['session-ghost'],
    'cache cleanup still runs for a missing log')
  assert.ok(calls.some(call => call[0] === 'detach' && call[1] === 'session-ghost'),
    'bookkeeping still detaches a missing log')
}

// 8. Unknown ids report not-found without touching disk.
{
  calls.length = 0
  const { ctx } = fakeContext()
  await assert.rejects(() => deleteChat(ctx, 'session-00000000-0000-4000-8000-000000000000'), (error) => {
    assert.equal(error.code, 'chat-delete/not-found')
    assert.equal(error.status, 404)
    return true
  })
  assert.deepEqual(destructiveCalls(calls), [])
}

// 9. Phase order for a chat that still has to be archived: archive first (so
//    providers schedule their follow-ups while the log is readable), then log
//    removal, then cache cleanup, then bookkeeping.
{
  calls.length = 0
  const workspace = {
    id: 'ws-1',
    sessionIds: ['session-other'],
    async detachSession(id) { calls.push(['detach', id]) },
  }
  const { ctx, state } = fakeContext({ workspaces: [workspace] })
  const result = await deleteChat(ctx, 'session-other')

  assert.deepEqual(result.targets, ['session-other'])
  assert.equal(existsSync(unrelated.directory), false)
  const order = calls.map(call => call[0])
  assert.ok(order.indexOf('archive') >= 0, 'a chat that is not archived yet is archived first')
  assert.ok(order.indexOf('archive') < order.lastIndexOf('stat'),
    'the archive call precedes the removal stat (the first stat is the initial snapshot)')
  assert.ok(order.indexOf('stat') < order.indexOf('cache'), 'log removal precedes cache cleanup')
  assert.ok(order.indexOf('cache') < order.indexOf('detach'), 'cache cleanup precedes bookkeeping')
  assert.equal(state.archived.includes('session-other'), false, 'the courtesy archive entry is cleared')
}

// 10. A resident Session whose log is already gone is the ghost of an earlier
//     delete: deleting it again must not answer not-found, it must hide the row.
{
  calls.length = 0
  const { ctx, state } = fakeContext({ resident: ['session-vanished'] })
  const result = await deleteChat(ctx, 'session-vanished')

  assert.equal(result.alreadyGone, true)
  assert.deepEqual(result.hidden, ['session-vanished'])
  assert.equal(state.archived.includes('session-vanished'), true,
    'the resident ghost is hidden behind the archive filter')
}

// 11. Reconciliation drops archive and pin entries that no longer resolve, and
//     leaves entries whose stored log still exists — or whose Session is still
//     resident — untouched.
{
  calls.length = 0
  const { ctx, state } = fakeContext({
    archived: ['session-target', 'session-vanished'],
    pinned: ['session-other', 'session-vanished'],
  })
  const result = await reconcileStaleReferences(ctx)

  assert.deepEqual([...result.unarchived].sort(), ['session-vanished'])
  assert.deepEqual(result.unpinned, ['session-vanished'])
  assert.equal(state.archived.includes('session-target'), true, 'a stored log keeps its archive entry')
  assert.equal(state.pinned.includes('session-other'), true, 'a stored log keeps its pin')
}

// 12. A resident ghost keeps its archive entry: the row is still listed, so the
//     entry is what hides it until the process drops the Session.
{
  calls.length = 0
  const { ctx, state } = fakeContext({ archived: ['session-vanished'], resident: ['session-vanished'] })
  const result = await reconcileStaleReferences(ctx)

  assert.deepEqual(result.unarchived, [], 'a resident ghost stays hidden')
  assert.deepEqual(result.hidden, [], 'it is already archived, so nothing to add')
  assert.equal(state.archived.includes('session-vanished'), true)
}

// 13. Reconciliation hides a visible resident ghost: a Session the Host still
//     holds, with events, whose stored log is gone, and which nobody archived.
{
  calls.length = 0
  const { ctx, state } = fakeContext({ resident: ['session-ghost'], events: ['session-ghost'] })
  const result = await reconcileStaleReferences(ctx)

  assert.deepEqual(result.hidden, ['session-ghost'])
  assert.equal(state.archived.includes('session-ghost'), true,
    'the ghost is moved behind the archive filter instead of showing in Ungrouped')
}

// 14. A blank resident Session — no events, not yet materialized — is left
//     visible rather than being mistaken for a ghost.
{
  calls.length = 0
  const { ctx, state } = fakeContext({ resident: ['session-blank'] })
  const result = await reconcileStaleReferences(ctx)

  assert.deepEqual(result.hidden, [])
  assert.equal(state.archived.includes('session-blank'), false)
}

// 15. Reconciliation prunes projection checkpoints that resolve to no stored
//     log — the leftover a resident Session's quit-time flush can recreate.
{
  calls.length = 0
  const { ctx, state } = fakeContext({
    resident: ['session-vanished'],
    events: ['session-vanished'],
    cacheKeys: ['session-other', 'session-vanished', 'session-ghost'],
  })
  const result = await reconcileStaleReferences(ctx)

  assert.deepEqual([...result.pruned].sort(), ['session-ghost', 'session-vanished'])
  assert.deepEqual(state.cache, ['session-other'],
    'a stored chat keeps its checkpoint; ghosts lose theirs')
}

rmSync(root, { recursive: true, force: true })
console.log('chat-delete contract test: PASS')
