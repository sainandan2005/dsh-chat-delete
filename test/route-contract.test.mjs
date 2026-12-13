// Route contract test: the HTTP surface of the plugin, driven without a browser.
//
// The regression this file exists for: up to DSH 0.2.2 the delete route opened
// with `connection.requestRejection()`. DSH 0.3.0 removed that member, so the
// handler threw before writing a response and the Web server answered an empty
// HTTP 400. This test mounts the real `apply()`, drives the real handlers, and
// asserts a JSON status for every wire case — which is only possible when the
// handler never reaches for a removed API.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const root = mkdtempSync(join(tmpdir(), 'chat-delete-route-'))
const calls = []

/** One stored Session fixture: a directory with a log file and a header. */
function makeSession(id, parentSession) {
  const directory = join(root, id)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'session.v4.jsonl.zstd'), 'log')
  return { header: { id, version: 4, createdAt: 1, cwd: root, ...(parentSession ? { parentSession } : {}) }, directory }
}

const target = makeSession('session-target')
const child = makeSession('session-child', 'session-target')
const unrelated = makeSession('session-other')
const fixtures = [target, child, unrelated]

/**
 * Build the Host context `apply()` mounts into, plus the wire tables it fills.
 * @param {object} options
 * @param {string[]} options.archived - ids in the registry's archive set.
 * @param {object[]} options.workspaces - workspaces the registry lists.
 */
function fakeHost({ archived = [], workspaces = [] } = {}) {
  const routes = new Map()
  const disposers = []
  const state = { archived: [...archived], cache: ['session-target', 'session-child'] }
  const byId = new Map(fixtures.map(entry => [entry.header.id, entry]))

  const ctx = {
    logger: { info: () => {}, warn: message => calls.push(['warn', message]) },
    emit(name, id) { calls.push(['emit', name, id]) },
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    webServer: {
      register(route) {
        assert.equal(routes.has(route.path), false, `route ${route.path} registered once`)
        routes.set(route.path, route)
        return () => { routes.delete(route.path) }
      },
    },
    // No `connection` service at all: a handler that still reached for
    // `connection.requestRejection` would throw here, and the test would fail.
    get(name) {
      if (name === 'agents' || name === 'sessions') return undefined
      if (name === 'sessionPersistence') {
        return {
          async stat(id) {
            const entry = byId.get(id)
            return entry === undefined ? undefined : {
              header: entry.header,
              location: { kind: 'jsonl', path: join(entry.directory, 'session.v4.jsonl.zstd') },
            }
          },
          async list() { return fixtures.map(entry => ({ header: entry.header })) },
        }
      }
      if (name === 'workspaceRegistry') {
        return {
          get archivedSessionIds() { return state.archived },
          get pinnedSessionIds() { return [] },
          async archiveSession(id) { state.archived.push(id) },
          async unarchiveSession(id) { state.archived = state.archived.filter(value => value !== id) },
          async unpinSession() {},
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
                    state.cache = state.cache.filter(key => !keys.includes(key))
                    return keys.length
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

  return { ctx, routes, state, dispose: () => { for (const disposer of disposers) disposer() } }
}

/** A minimal IncomingMessage stand-in carrying exactly the fields the route reads. */
function request({ method = 'POST', contentType = 'application/json', body = '{}' } = {}) {
  const chunks = [Buffer.from(body)]
  return {
    method,
    headers: contentType === undefined ? {} : { 'content-type': contentType },
    async * [Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    resume() {},
  }
}

/** A minimal ServerResponse stand-in that records status, headers and body. */
function response() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

/**
 * Drive one registered route the way `WebServer` does after admission.
 * @returns the recorded status, headers and parsed JSON body.
 */
async function dispatch(routes, path, options) {
  const route = routes.get(path)
  assert.ok(route, `route ${path} is registered`)
  const res = response()
  await route.handler(request(options), res)
  const payload = res.body === '' ? null : JSON.parse(res.body)
  return { status: res.statusCode, headers: res.headers, payload }
}

// 0. Both routes are fenced by the Host, not by a handler-local helper.
{
  const { ctx, routes, dispose } = fakeHost()
  apply(ctx)
  for (const path of ['/chat-delete/delete', '/chat-delete/archived']) {
    assert.equal(routes.get(path)?.auth, 'required', `${path} declares required auth`)
  }
  dispose()
}

// 1. A delete over the wire returns the success payload and purges the transcript.
{
  calls.length = 0
  const workspace = {
    id: 'ws-1',
    sessionIds: ['session-target'],
    async detachSession(id) { calls.push(['detach', id]) },
  }
  const { ctx, routes, state, dispose } = fakeHost({ workspaces: [workspace] })
  apply(ctx)

  const result = await dispatch(routes, '/chat-delete/delete', {
    body: JSON.stringify({ sessionId: 'session-target' }),
  })

  assert.equal(result.status, 200, 'a valid delete is answered with JSON, not an empty 400')
  assert.deepEqual(result.payload, {
    ok: true, deleted: 2, cleared: 2, stopped: 0, hidden: 0, alreadyGone: false,
  })
  assert.equal(existsSync(target.directory), false, 'the transcript directory is removed')
  assert.equal(existsSync(child.directory), false, 'the subagent transcript is removed with it')
  assert.equal(existsSync(unrelated.directory), true, 'an unrelated chat is untouched')
  assert.deepEqual(state.cache, [], 'the projection checkpoints are dropped')
  assert.deepEqual(calls.filter(call => call[0] === 'emit').map(call => call[2]).sort(),
    ['session-child', 'session-target'])
  dispose()
}

// 2. An unknown id is a JSON 404, which proves the handler ran to completion.
{
  const { ctx, routes, dispose } = fakeHost()
  apply(ctx)
  const result = await dispatch(routes, '/chat-delete/delete', {
    body: JSON.stringify({ sessionId: 'session-00000000-0000-4000-8000-000000000000' }),
  })
  assert.equal(result.status, 404)
  assert.equal(result.payload.code, 'chat-delete/not-found')
  dispose()
}

// 3. Every refusal the route owns still answers its own status and JSON code.
{
  const { ctx, routes, dispose } = fakeHost()
  apply(ctx)

  const wrongMethod = await dispatch(routes, '/chat-delete/delete', { method: 'GET' })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const wrongType = await dispatch(routes, '/chat-delete/delete', { contentType: 'text/plain' })
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.payload.code, 'chat-delete/media-type')

  const notJson = await dispatch(routes, '/chat-delete/delete', { body: 'not json' })
  assert.equal(notJson.status, 400)
  assert.equal(notJson.payload.code, 'chat-delete/bad-request')

  const missingId = await dispatch(routes, '/chat-delete/delete', { body: '{}' })
  assert.equal(missingId.status, 400)
  assert.equal(missingId.payload.code, 'chat-delete/bad-request')

  const oversize = await dispatch(routes, '/chat-delete/delete', { body: 'x'.repeat(16 * 1024 + 1) })
  assert.equal(oversize.status, 413)
  assert.equal(oversize.payload.code, 'chat-delete/too-large')

  dispose()
}

// 4. The read-only companion route answers its report, and its own method rule.
{
  const { ctx, routes, dispose } = fakeHost({ archived: ['session-other'] })
  apply(ctx)

  const report = await dispatch(routes, '/chat-delete/archived', { body: '{}' })
  assert.equal(report.status, 200)
  assert.deepEqual(report.payload, { ok: true, ids: ['session-other'] })

  const wrongMethod = await dispatch(routes, '/chat-delete/archived', { method: 'GET' })
  assert.equal(wrongMethod.status, 405)

  dispose()
}

rmSync(root, { recursive: true, force: true })
console.log('chat-delete route contract test: PASS')
