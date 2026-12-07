/**
 * Host half of the session-deleter bundle.
 *
 * DSH exposes no session-deletion API: the persistence seam is append-only
 * (`SessionPersistence` has create/open/flush/stat/list) and the workspace
 * registry only hides sessions. A session's content therefore lives in the
 * JSONL backend's session-owned directory, and this plugin removes exactly
 * that directory after proving it belongs to one stored session and that no
 * live Agent owns it.
 *
 * Two callers share one operation:
 * - the `delete_session` agent tool, and
 * - the sidebar action, which reaches this half over a same-origin HTTP route
 *   (bundle clients cannot add generated Remote namespaces at build time).
 *
 * Cordis hands a service only to a context that declared it, so the operation
 * runs inside one injection scope. Registry and query reads are a second,
 * nested scope: a deployment without them deletes correctly and just skips the
 * derived cleanup.
 */
import { promises as fsp } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export const name = 'session-deleter'

/** The tool registry is the one hard dependency; every service runs in a scope. */
export const inject = ['tools']

/** Same-origin endpoint the Client half posts to. */
export const DELETE_ROUTE = '/_dsh/session-deleter/delete'

/** Request header a form post or cross-origin simple request cannot set. */
const REQUEST_HEADER = 'x-dsh-session-deleter'

/** Largest accepted batch; the UI sends one, the tool may send several. */
const MAX_BATCH = 20

/** Uploaded body ceiling; a delete request carries ids only. */
const MAX_BODY_BYTES = 64 * 1024

/** Session identities DSH mints: safe as a single path segment and a JSON key. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** The JSONL backend's admitted log file names inside one session directory. */
const SESSION_LOG = /^session(\.[A-Za-z0-9]+)?\.jsonl(\.zstd)?$/

/** A stable reason the caller can localize instead of parsing a message. */
const REASON = {
  invalid: 'invalid',
  unsupported: 'unsupported',
  'not-found': 'not-found',
  'in-use': 'in-use',
  'unsafe-path': 'unsafe-path',
  io: 'io',
  internal: 'internal',
}

/** One refused deletion, carrying the stable reason for the caller. */
class DeleteFailure extends Error {
  /**
   * @param {string} code - one of `REASON`.
   * @param {string} message - technical detail; the UI looks the code up in its locale.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SessionDeleteFailure'
    this.code = code
  }
}

/**
 * Register the agent tool and the browser-facing delete route.
 * @param {object} ctx - Host plugin context.
 */
export function apply(ctx) {
  /** The active injection scopes: `{ scope, extras }`, replaced on every re-injection. */
  let live

  const disposeCore = ctx.inject(['sessionPersistence', 'sessions', 'agents'], (scope) => {
    const entry = { scope, extras: undefined }
    live = entry
    const disposeExtras = scope.inject(['workspaceRegistry', 'sessionQuery'], (extras) => {
      entry.extras = extras
      return () => {
        if (entry.extras === extras) entry.extras = undefined
      }
    })
    return () => {
      if (typeof disposeExtras === 'function') disposeExtras()
      if (live === entry) live = undefined
    }
  })
  ctx.effect(() => () => { if (typeof disposeCore === 'function') disposeCore() }, 'session-deleter: injection scope')

  /**
   * The active services, or a refusal when the deployment stores no sessions.
   * @returns {{scope: object, extras: object|undefined}} the live scopes.
   */
  const requireScope = () => {
    if (live === undefined) {
      throw new DeleteFailure(REASON.unsupported, 'no session persistence backend is available')
    }
    return live
  }

  ctx.effect(() => ctx.tools.register({
    name: 'delete_session',
    description: 'Permanently delete one or more DSH sessions and their stored conversation logs. The session disappears from every sidebar and its messages, tool output, and titles are removed from disk; this cannot be undone and there is no undo history. Deleting a session also removes its subagent logs, its projection-cache row, and its workspace account entry, and prunes the project directory once no session remains in it. A session that is currently loaded in this process (its Agent is live, e.g. the session you are running in) cannot be deleted; the call fails with reason "in-use" and the user must restart DSH first. Content-addressed attachments shared with other sessions, and the full-text search index (pruned on its next search), are left alone.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionIds'],
      properties: {
        sessionIds: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH,
          items: { type: 'string' },
          description: 'Session ids to delete, for example "session-01234567-89ab-cdef-0123-456789abcdef".',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deleted: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                sessionId: { type: 'string' },
                bytes: { type: 'integer' },
                subagents: { type: 'integer' },
              },
            },
          },
          failed: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                sessionId: { type: 'string' },
                code: { type: 'string' },
                message: { type: 'string' },
              },
            },
          },
          totalBytes: { type: 'integer' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderOutcome(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const ids = Array.isArray(args?.sessionIds) ? args.sessionIds : []
      if (ids.length === 0) throw new Error('delete_session requires at least one session id')
      return await deleteSessions(ctx, requireScope(), ids.slice(0, MAX_BATCH))
    },
  }), 'session-deleter: delete_session tool')

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: DELETE_ROUTE,
      handler: (req, res) => { void answerRoute(ctx, requireScope, req, res) },
    }), 'session-deleter: delete route')
  })
}

/**
 * Delete every requested session, isolating each failure.
 * @param {object} ctx - Host plugin context.
 * @param {{scope: object, extras: object|undefined}} entry - the live injection scopes.
 * @param {readonly string[]} sessionIds - requested identities.
 * @returns {Promise<{deleted: object[], failed: object[], totalBytes: number}>} per-session outcome.
 */
async function deleteSessions(ctx, entry, sessionIds) {
  const deleted = []
  const failed = []
  let totalBytes = 0
  const seen = new Set()
  for (const sessionId of sessionIds) {
    if (typeof sessionId !== 'string' || seen.has(sessionId)) continue
    seen.add(sessionId)
    try {
      const outcome = await deleteSession(ctx, entry, sessionId)
      deleted.push({ sessionId, bytes: outcome.bytes, subagents: outcome.subagents })
      totalBytes += outcome.bytes
    } catch (error) {
      failed.push({ sessionId, code: reasonOf(error), message: messageOf(error) })
    }
  }
  return { deleted, failed, totalBytes }
}

/**
 * Delete one session's stored directory and everything derived from its row.
 * @param {object} ctx - Host plugin context.
 * @param {{scope: object, extras: object|undefined}} entry - the live injection scopes.
 * @param {string} sessionId - the session to remove.
 * @returns {Promise<{bytes: number, subagents: number}>} freed size and removed descendant logs.
 */
async function deleteSession(ctx, entry, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new DeleteFailure(REASON.invalid, `"${String(sessionId)}" is not a session id`)
  }
  const persistence = entry.scope.sessionPersistence
  assertCold(entry.scope, sessionId)

  const target = await planRemoval(persistence, sessionId)
  if (target === undefined) {
    throw new DeleteFailure(REASON['not-found'], `session "${sessionId}" has no stored log`)
  }
  const plans = [target, ...await planDescendants(entry, sessionId)]

  // Take write ownership first: a claimed session (live Agent, other process,
  // or an in-flight migration) refuses here instead of racing the removal.
  await claimWrite(persistence, sessionId)

  let bytes = 0
  const removed = []
  for (const plan of plans) {
    try {
      bytes += await measureDirectory(plan.directory)
      await fsp.rm(plan.directory, { recursive: true, force: true })
      removed.push(plan.sessionId)
    } catch (error) {
      if (plan.sessionId === sessionId) {
        throw new DeleteFailure(REASON.io, `cannot remove "${plan.directory}": ${messageOf(error)}`)
      }
      ctx.logger?.warn?.(`session-deleter: subagent log "${plan.sessionId}" left in place: ${messageOf(error)}`)
    }
  }

  // Derived artifacts of the removed rows: the per-session projection cache
  // entry and the project directory once its last session is gone.
  const project = dirname(target.directory)
  const dataHome = dirname(dirname(dirname(target.directory)))
  for (const id of removed) await dropProjectionCacheRow(dataHome, id)
  await pruneEmptyProjectDirectory(project)

  await forgetSession(ctx, entry, sessionId)
  return { bytes, subagents: removed.length - 1 }
}

/**
 * Drop one session's persisted projection-cache entry.
 *
 * The cache is a derived row bound to a session's header identity; a stale row
 * is never listed and never seeds another session, but it would outlive the
 * content it summarises. The JSON storage backend keeps one file per record, so
 * removing that file is the whole invalidation.
 * @param {string} dataHome - the DSH data directory that holds `storages/`.
 * @param {string} sessionId - the removed session.
 */
async function dropProjectionCacheRow(dataHome, sessionId) {
  if (!SESSION_ID.test(sessionId)) return
  const row = join(dataHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  try {
    await fsp.rm(row, { force: true })
  } catch {
    // A cache row that cannot be removed is harmless; the next write replaces it.
  }
}

/**
 * Remove a project directory once it holds no session directory at all.
 * @param {string} project - the `--<cwd>--` or `_no-cwd` directory.
 */
async function pruneEmptyProjectDirectory(project) {
  const projectName = basename(project)
  if (projectName !== '_no-cwd' && !(projectName.startsWith('--') && projectName.endsWith('--'))) return
  try {
    const rest = await fsp.readdir(project)
    if (rest.length === 0) await fsp.rmdir(project)
  } catch {
    // Non-empty, already gone, or not removable: leaving it changes nothing.
  }
}

/**
 * Refuse a session this process still drives: only the Agent owner holds the
 * disposer capability, so a plugin cannot legally tear it down.
 * @param {object} scope - a context that injected `agents` and `sessions`.
 * @param {string} sessionId - the session to check.
 */
function assertCold(scope, sessionId) {
  if (scope.agents.get(sessionId) !== undefined || scope.sessions.get(sessionId) !== undefined) {
    throw new DeleteFailure(
      REASON['in-use'],
      `session "${sessionId}" is live in this process; restart DSH to make it deletable`,
    )
  }
}

/**
 * Resolve one stored session's directory and prove it is a session log layout.
 * @param {object} persistence - the persistence service.
 * @param {string} sessionId - the session to plan.
 * @returns {Promise<{sessionId: string, directory: string}|undefined>} the directory, or undefined when unstored.
 */
async function planRemoval(persistence, sessionId) {
  const snapshot = await persistence.stat(sessionId)
  if (snapshot === undefined) return undefined
  const location = snapshot.location
  if (location === undefined) return undefined
  if (location.kind !== 'jsonl') {
    throw new DeleteFailure(REASON.unsupported, `session storage backend "${location.kind}" is not supported`)
  }
  if (typeof location.path !== 'string' || !isAbsolute(location.path)) {
    throw new DeleteFailure(REASON['unsafe-path'], 'the stored log path is not absolute')
  }
  const directory = resolve(dirname(location.path))
  await assertSessionDirectory(directory)
  return { sessionId, directory }
}

/**
 * Plan removal of the inherited subagent logs, which are hidden from the
 * sidebar but still hold conversation content.
 * @param {{extras: object|undefined}} entry - the live injection scopes.
 * @param {string} sessionId - the parent session.
 * @returns {Promise<Array<{sessionId: string, directory: string}>>} removable descendants.
 */
async function planDescendants(entry, sessionId) {
  const query = entry.extras?.sessionQuery
  if (query === undefined) return []
  const persistence = entry.scope.sessionPersistence
  let trace
  try {
    trace = await query.traceSession(sessionId)
  } catch {
    return []
  }
  const plans = []
  for (const node of flattenDescendants(trace.descendants, new Set())) {
    const childId = node.session?.header?.id
    if (typeof childId !== 'string' || childId === sessionId) continue
    try {
      assertCold(entry.scope, childId)
      const plan = await planRemoval(persistence, childId)
      if (plan !== undefined) plans.push(plan)
    } catch {
      // A live or unreadable descendant stays: it never blocks the parent.
    }
  }
  return plans
}

/**
 * Flatten the trace's lineage tree, keeping each descendant record once.
 * @param {readonly object[]|undefined} nodes - lineage nodes from `traceSession`.
 * @param {Set<string>} seen - identities already collected.
 * @returns {object[]} every descendant record.
 */
function flattenDescendants(nodes, seen) {
  const out = []
  for (const node of nodes ?? []) {
    const id = node?.session?.header?.id
    if (typeof id === 'string') {
      if (seen.has(id)) continue
      seen.add(id)
      out.push(node)
    }
    out.push(...flattenDescendants(node?.descendants, seen))
  }
  return out
}

/**
 * Prove a directory is one JSONL session directory before removing it.
 *
 * The backend stores a session under `<root>/--<normalized-cwd>--/<encoded-id>/`,
 * or `_no-cwd/` when the header has no directory, and every admitted generation
 * is a `session*.jsonl[.zstd]` file. Both facts are checked so a bug or a
 * foreign backend can never turn this into an arbitrary directory delete.
 * @param {string} directory - resolved session directory.
 */
async function assertSessionDirectory(directory) {
  const project = basename(dirname(directory))
  const projectOk = project === '_no-cwd' || (project.startsWith('--') && project.endsWith('--') && project.length > 4)
  if (!projectOk) {
    throw new DeleteFailure(REASON['unsafe-path'], `"${directory}" is not inside a session project directory`)
  }
  let entries
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true })
  } catch (error) {
    throw new DeleteFailure(REASON.io, `cannot read "${directory}": ${messageOf(error)}`)
  }
  const hasLog = entries.some(entry => entry.isFile() && SESSION_LOG.test(entry.name))
  if (!hasLog) {
    throw new DeleteFailure(REASON['unsafe-path'], `"${directory}" holds no session log file`)
  }
}

/**
 * Take the backend's single-writer claim and release it again.
 *
 * A current-format log is opened and closed: success proves nothing else owns
 * the session. A historical generation is skipped because opening it for write
 * would publish a migrated successor we are about to delete anyway, and no
 * live Agent can hold an un-migrated write handle.
 * @param {object} persistence - the persistence service.
 * @param {string} sessionId - the session to claim.
 */
async function claimWrite(persistence, sessionId) {
  const snapshot = await persistence.stat(sessionId)
  if (snapshot?.formatStatus === 'migration-required') return
  let handle
  try {
    handle = await persistence.open(sessionId, 'write')
  } catch (error) {
    throw new DeleteFailure(REASON['in-use'], `session "${sessionId}" is owned by another writer: ${messageOf(error)}`)
  }
  try {
    await handle.close()
  } catch (error) {
    throw new DeleteFailure(REASON.io, `cannot release "${sessionId}": ${messageOf(error)}`)
  }
}

/**
 * Total size of the files a directory removal will free.
 * @param {string} directory - the session directory.
 * @returns {Promise<number>} bytes across its regular files.
 */
async function measureDirectory(directory) {
  let bytes = 0
  let entries
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    try {
      bytes += (await fsp.stat(resolve(directory, entry.name))).size
    } catch {
      // A file that vanished between readdir and stat simply contributes nothing.
    }
  }
  return bytes
}

/**
 * Drop the session from the surfaces that outlive its files: the workspace
 * account, the archive and pin sets, and connected clients' session lists.
 * @param {object} ctx - Host plugin context.
 * @param {{extras: object|undefined}} entry - the live injection scopes.
 * @param {string} sessionId - the deleted session.
 */
async function forgetSession(ctx, entry, sessionId) {
  const registry = entry.extras?.workspaceRegistry
  if (registry !== undefined) {
    for (const call of [
      () => registry.unarchiveSession(sessionId),
      () => registry.unpinSession(sessionId),
    ]) {
      try {
        await call()
      } catch (error) {
        ctx.logger?.warn?.(`session-deleter: workspace cleanup for "${sessionId}" failed: ${messageOf(error)}`)
      }
    }
    try {
      for (const workspace of registry.list()) {
        if (!workspace.sessionIds.includes(sessionId)) continue
        await workspace.detachSession(sessionId)
      }
    } catch (error) {
      ctx.logger?.warn?.(`session-deleter: detaching "${sessionId}" failed: ${messageOf(error)}`)
    }
  }
  // The Session Controller emits this when a live session is disposed; clients
  // treat it as "this row is gone", which is exactly what just happened.
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`session-deleter: removal notice failed: ${messageOf(error)}`)
  }
}

/**
 * Answer one HTTP delete request.
 * @param {object} ctx - Host plugin context.
 * @param {() => {scope: object, extras: object|undefined}} requireScope - resolves the live scopes.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {import('node:http').ServerResponse} res - the response.
 */
async function answerRoute(ctx, requireScope, req, res) {
  const send = (status, body) => {
    if (res.headersSent) return
    try {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    } catch (error) {
      ctx.logger?.warn?.(`session-deleter: cannot answer the delete request: ${messageOf(error)}`)
    }
  }
  try {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      send(405, { ok: false, error: { code: REASON.invalid, message: 'POST is required' } })
      return
    }
    if (!admitted(req)) {
      send(415, { ok: false, error: { code: 'forbidden', message: 'application/json and the plugin header are required' } })
      return
    }
    let parsed
    try {
      parsed = JSON.parse(await readBody(req))
    } catch (error) {
      if (error instanceof DeleteFailure) throw error
      throw new DeleteFailure(REASON.invalid, `the request body is not JSON: ${messageOf(error)}`)
    }
    const ids = Array.isArray(parsed?.sessionIds) ? parsed.sessionIds.filter(id => typeof id === 'string') : []
    if (ids.length === 0 || ids.length > MAX_BATCH) {
      send(400, { ok: false, error: { code: REASON.invalid, message: `send 1-${MAX_BATCH} session ids` } })
      return
    }
    const outcome = await deleteSessions(ctx, requireScope(), ids)
    send(200, { ok: true, ...outcome })
  } catch (error) {
    const code = reasonOf(error)
    ctx.logger?.warn?.(`session-deleter: delete request failed: ${messageOf(error)}`)
    send(code === REASON.invalid ? 400 : 500, { ok: false, error: { code, message: messageOf(error) } })
  }
}

/**
 * Reject a request cross-origin JavaScript or a plain form could forge: the
 * JSON content type plus a custom header forces a CORS preflight this route
 * never answers.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {boolean} whether the request carries both markers.
 */
function admitted(req) {
  const contentType = String(req.headers['content-type'] ?? '')
  const marker = req.headers[REQUEST_HEADER]
  return /^application\/json\b/i.test(contentType) && typeof marker === 'string' && marker !== ''
}

/**
 * Read a request body under a hard ceiling.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @returns {Promise<string>} the decoded body.
 */
function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        rejectBody(new DeleteFailure(REASON.invalid, 'request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => { resolveBody(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', rejectBody)
  })
}

/**
 * The stable reason of a thrown value.
 * @param {unknown} error - the thrown value.
 * @returns {string} a `REASON` member.
 */
function reasonOf(error) {
  return error instanceof DeleteFailure && Object.hasOwn(REASON, error.code) ? error.code : REASON.internal
}

/**
 * A message safe to hand to a caller or a log.
 * @param {unknown} error - the thrown value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the tool result for the model.
 * @param {object} value - the tool result.
 * @returns {string} a short human-readable summary.
 */
function renderOutcome(value) {
  const lines = []
  for (const entry of value.deleted ?? []) {
    const subagents = entry.subagents > 0 ? ` (+${entry.subagents} subagent log${entry.subagents === 1 ? '' : 's'})` : ''
    lines.push(`deleted ${entry.sessionId}${subagents}`)
  }
  for (const entry of value.failed ?? []) {
    lines.push(`failed ${entry.sessionId}: ${entry.code} — ${entry.message}`)
  }
  lines.push(`${(value.deleted ?? []).length} deleted, ${(value.failed ?? []).length} failed, ${formatBytes(value.totalBytes)} freed`)
  return lines.join('\n')
}

/**
 * Render a byte count.
 * @param {number|undefined} bytes - the size.
 * @returns {string} a rounded unit.
 */
function formatBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : 0
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[unit]}`
}
