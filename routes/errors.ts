/**
 * bughq — error ingest + issue API.
 *
 * The browser/server SDK (served at `/sdk.js`) POSTs captured errors to
 * `/errors`. Each event is fingerprinted and rolled up into an Issue (the
 * triage unit). The dashboard reads issues from `GET /api/projects/{id}/issues`.
 * Storage is Postgres, queried through bun-query-builder's `db`.
 */

import { projectReadAccess, projectTriageAccess, sessionUser } from '../app/Support/access'
import { db } from '@stacksjs/database'
import { route } from '@stacksjs/router'
import { sameOrigin } from '../app/Support/origin'
import { healthResponse } from '../app/Support/health'
import { USAGE_HEADER } from '@stacksjs/hq/meter'
import { admitError, usageCounter } from '../app/Billing/meter'
import { isPro } from '../app/Billing/pro'
import { clientIp } from '../app/Support/client-ip'
import { dispatchAlerts } from '../app/Errors/alerts'
import { categorize, culprit, fingerprint, fingerprintFromParts, issueTitle, randomId } from '../app/Errors/fingerprint'
import { authorizeIngest } from '../app/Errors/ingest'
import { allowAlert, rateLimit } from '../app/Errors/limits'
import { isDesktopPlatform, isNativePlatform, nativeCulprit, nativeFingerprintParts, parseNativeException, renderNativeStack } from '../app/Errors/native'
import { buildMetadata, clip, col255, headerIngestKey, MAX_MESSAGE, MAX_STACK, parseBatchEnvelope, parseIngestEnvelope } from '../app/Errors/payload'
import { buildDesktopSdkScript } from '../app/Errors/desktop-sdk'
import { scrubDesktopText, scrubValue } from '../app/Errors/scrub'
import { sessionFromEvent } from '../app/Releases/health'
import { parseSessions, recordSessions } from '../app/Releases/sessions'
import { symbolicate, symbolicateJs } from '../app/Symbols/store'
import { bulkIssueIds, isIssueStatus, MAX_BULK_TRIAGE, snoozedUntil } from '../app/Errors/triage'
import { ingestUrl } from '../app/Support/urls'

// Ingest abuse bounds. The public key gate is not enough on its own - a script
// with the key (readable from any bundle) could flood the ingest.
const MAX_BODY_BYTES = 256 * 1024 // reject payloads larger than this outright
// Fixed-window quotas (per process): per project, and per client IP across
// projects. Generous enough for a real error storm's client-deduped traffic,
// tight enough to kill a Postman flood.
const PROJECT_LIMIT = 120
const IP_LIMIT = 300
const RATE_WINDOW_MS = 10_000

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-BugHQ-Key, Authorization',
  'Access-Control-Max-Age': '86400',
  // Without this a browser SDK cannot read the header the ingest answers with.
  'Access-Control-Expose-Headers': USAGE_HEADER,
}

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS, ...extraHeaders } })
}

// Resolve the current user from a bearer token (external API-token callers) or
// the HttpOnly `auth-token` session cookie (the dashboard's triage fetches now
// send credentials:'same-origin' with no bearer, and the plain HTML resolve
// form POST carries only the cookie). Used to owner-scope the issue endpoints
// so no tenant can read/mutate another tenant's issues.
async function userFromRequest(request: any): Promise<any | null> {
  const authHeader = request.headers?.get?.('authorization') ?? ''
  let token = request.bearerToken?.() ?? authHeader.replace(/^Bearer\s+/i, '')
  if (!token) {
    // `auth-token` is the single HttpOnly session cookie every auth entry point
    // sets (app/Support/authCookie.ts). Browser navigations and the plain
    // HTML resolve form (/issue/{id}/status) carry only this cookie, no bearer.
    const cookie = request.headers?.get?.('cookie') ?? ''
    const m = cookie.match(/(?:^|;)\s*auth-token=([^;]+)/)
    if (m)
      token = decodeURIComponent(m[1])
  }
  // A full session only: an API token acts through the triage endpoints below.
  return sessionUser(token)
}

/** The user's email, lowercased, for case-insensitive membership matching. */
function userEmail(user: any): string {
  return String(user?.email ?? '').trim().toLowerCase()
}

// CSRF belt-and-suspenders for the cookie-authenticated, CSRF-exempt issue
// endpoints. These accept a `token` cookie and are `.skipCsrf()`, so SameSite
// (Lax) is the only thing stopping a cross-site POST today. When the browser
// sends an Origin, require it to match this host; a forged cross-site request
// carries the attacker's Origin and is rejected. Absent Origin (non-browser
// callers, some same-origin form posts) falls through to the cookie+SameSite
// gate, and bearer-token API calls are same-origin anyway.
/**
 * True when `user` can access the issue: they own the project it belongs to, or
 * they're an invited member of it. Viewing and triage (resolve/ignore) are open
 * to members; only administrative actions are owner-only (see routes/projects).
 */
async function ownsIssue(user: any, issueId: string): Promise<boolean> {
  const row = (await db.unsafe(
    `SELECT 1 FROM issues i JOIN projects p ON p.id = i.project_id
     WHERE i.id = $1 AND (
       p.owner_id = $2
       OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND lower(m.email) = $3)
     ) LIMIT 1`,
    [issueId, Number(user.id), userEmail(user)],
  ))?.[0]
  return !!row
}

/** True when `user` can access the project (owner or invited member). */
async function ownsProject(user: any, projectId: string): Promise<boolean> {
  const row = (await db.unsafe(
    `SELECT 1 FROM projects p
     WHERE p.id = $1 AND (
       p.owner_id = $2
       OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND lower(m.email) = $3)
     ) LIMIT 1`,
    [projectId, Number(user.id), userEmail(user)],
  ))?.[0]
  return !!row
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

route.options('/errors', () => new Response(null, { status: 204, headers: CORS }))
route.options('/api/errors', () => new Response(null, { status: 204, headers: CORS }))

async function lookupIngestProject(requestedProject: string | null, providedKey: string | null) {
  if (requestedProject) {
    return (await db.unsafe(
      'SELECT id, ingest_key, is_active, owner_id, console_muted FROM projects WHERE id = $1 LIMIT 1',
      [String(requestedProject)],
    ))?.[0] ?? null
  }
  if (providedKey) {
    return (await db.unsafe(
      'SELECT id, ingest_key, is_active, owner_id, console_muted FROM projects WHERE ingest_key = $1 LIMIT 1',
      [String(providedKey)],
    ))?.[0] ?? null
  }
  return null
}

async function storeIngestEvent(
  project: any,
  projectId: string,
  ownerPro: boolean,
  body: Record<string, any>,
  parsedValue: { errorType: string, message: string, stack?: string, fingerprintParts: string[] | null },
  request: any,
): Promise<{ status: number, body: Record<string, unknown>, headers?: Record<string, string> }> {
  const now = new Date().toISOString()

  // Server-side off switch for console-derived issues.
  if (project.console_muted === true && parsedValue.errorType === 'ConsoleError')
    return { status: 200, body: { ok: true, muted: true } }

  // Meter this event against the owning account, and decide whether to keep it.
  const ownerId = project?.owner_id == null ? null : Number(project.owner_id)
  const quota = admitError(usageCounter, ownerId, ownerPro)
  if (!quota.accept)
    return { status: 200, body: { ok: true, sampled: true }, headers: quota.headers }

  const { fingerprintParts: fpOverride } = parsedValue
  let { errorType, message, stack } = parsedValue

  const platform = isNativePlatform(body.platform) ? body.platform : null
  const rawException = platform ? parseNativeException(body.exception) : null
  let nativeParts: string[] | null = null
  let nativeWhere: string | null = null
  let stored: Record<string, any> = body

  // Desktop events frequently carry local user paths (`/Users/<name>/...`).
  // Normalize them on ingest as well as in the SDK so usernames never land in
  // stored issues and identical bugs across different machines share one issue.
  if (isDesktopPlatform(platform)) {
    message = clip(scrubDesktopText(message), MAX_MESSAGE)
    if (stack)
      stack = clip(scrubDesktopText(stack), MAX_STACK)
    stored = {
      ...body,
      ...(body.extra && typeof body.extra === 'object' ? { extra: scrubValue(body.extra) } : {}),
      ...(Array.isArray(body.breadcrumbs) ? { breadcrumbs: scrubValue(body.breadcrumbs) } : {}),
      ...(body.report && typeof body.report === 'object' ? { report: scrubValue(body.report) } : {}),
    }
  }

  if (platform && rawException) {
    const sym = await symbolicate(projectId, platform, typeof body.release === 'string' ? body.release : null, rawException, {
      appPackage: typeof body.contexts?.app?.id === 'string' ? body.contexts.app.id : undefined,
      type: errorType,
      message,
    })
    errorType = clip(sym.type ?? errorType, 255)
    message = clip(isDesktopPlatform(platform) ? scrubDesktopText(sym.message ?? message) : (sym.message ?? message), MAX_MESSAGE)
    stack = clip(renderNativeStack(platform, errorType, message, sym.exception), MAX_STACK)
    nativeParts = nativeFingerprintParts(platform, errorType, sym.exception)
    nativeWhere = nativeCulprit(platform, sym.exception)
    stored = {
      ...stored,
      exception: sym.exception,
      symbolication: { symbolicated: sym.symbolicated, missing: sym.missing },
    }
  }
  else if (stack) {
    const js = await symbolicateJs(projectId, typeof body.release === 'string' ? body.release : null, stack, {
      expectMaps: isDesktopPlatform(platform),
    })
    if (js.symbolicated || js.missing.length) {
      stack = clip(isDesktopPlatform(platform) ? scrubDesktopText(js.stack) : js.stack, MAX_STACK)
      stored = { ...stored, symbolication: { symbolicated: js.symbolicated, missing: js.missing } }
    }
  }

  const fp = fpOverride
    ? fingerprintFromParts(fpOverride)
    : nativeParts
      ? fingerprintFromParts(nativeParts)
      : fingerprint(errorType, message, stack)

  const title = issueTitle(errorType, message)
  const where = nativeWhere ?? culprit(stack)
  const rolled = (await db.unsafe(
    `WITH prev AS (
       SELECT status AS prev_status FROM issues
        WHERE project_id = $2 AND fingerprint = $3
     ), up AS (
       INSERT INTO issues (
         id, project_id, fingerprint, title, culprit, error_type, level,
         status, count, users_affected, first_seen, last_seen
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'unresolved', 1, 0, $8, $8)
       ON CONFLICT (project_id, fingerprint) DO UPDATE SET
         count      = COALESCE(issues.count, 0) + 1,
         last_seen  = GREATEST(issues.last_seen, EXCLUDED.last_seen),
         first_seen = COALESCE(issues.first_seen, EXCLUDED.first_seen),
         status     = CASE
                        WHEN issues.status IS NULL      THEN 'unresolved'
                        WHEN issues.status = 'resolved' THEN 'unresolved'
                        ELSE issues.status
                      END
       RETURNING id, count, (xmax = 0) AS inserted
     )
     SELECT up.id, up.count, up.inserted, (SELECT prev_status FROM prev) AS prev_status
       FROM up`,
    [randomId(), String(projectId), fp, title, col255(where), col255(errorType), col255(body.level ?? 'error'), now],
  ))?.[0]

  if (!rolled?.id)
    return { status: 500, body: { error: 'could not record issue' } }

  const issueId = String(rolled.id)
  const isNewIssue = rolled.inserted === true
  const isRegression = !isNewIssue && String(rolled.prev_status ?? '') === 'resolved'

  if ((isNewIssue || isRegression) && await allowAlert(String(projectId))) {
    const kind = isNewIssue ? 'new' : 'regression'
    dispatchAlerts(String(projectId), {
      id: issueId,
      title,
      culprit: where,
      level: body.level ?? 'error',
      environment: body.environment ?? null,
      count: Number(rolled.count ?? 1),
    }, kind).catch(err => console.error(`[alerts] ${kind} alert failed:`, err instanceof Error ? err.message : err))
  }

  await db.insertInto('error_events').values({
    id: randomId(),
    project_id: String(projectId),
    issue_id: issueId,
    message,
    stack: stack ?? null,
    error_type: col255(errorType),
    category: col255(categorize(errorType, message)),
    severity: col255(body.level ?? 'error'),
    fingerprint: fp,
    url: body.url ?? null,
    browser: col255(body.browser),
    os: col255(body.os),
    user_agent: request.headers?.get('user-agent') ?? null,
    framework: col255(body.framework),
    release: col255(body.release),
    environment: col255(body.environment ?? 'production'),
    user_context: body.user ? JSON.stringify(body.user) : null,
    metadata: buildMetadata(stored),
    timestamp: now,
  }).execute()

  const sessionUpdate = sessionFromEvent(body, platform, rawException, now)
  if (sessionUpdate)
    await recordSessions(projectId, [sessionUpdate]).catch(err => console.error('[sessions] could not mark session:', err instanceof Error ? err.message : err))

  return { status: 201, body: { ok: true, issue: issueId }, headers: quota.headers }
}

async function errorIngest(request: any): Promise<Response> {
  const declaredLen = Number(request.headers?.get('content-length') || 0)
  if (declaredLen > MAX_BODY_BYTES)
    return json({ error: 'payload too large' }, 413)

  const body = request.jsonBody ?? {}
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES)
    return json({ error: 'payload too large' }, 413)
  const parsed = parseIngestEnvelope(body, headerIngestKey(request.headers))
  if (!parsed.ok)
    return json({ error: parsed.error }, 400)

  const ip = clientIp(request)
  const ipLimit = await rateLimit(`ip:${ip}`, IP_LIMIT, RATE_WINDOW_MS)
  if (!ipLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(ipLimit.retryAfter) })

  const { providedKey, requestedProject } = parsed.value
  const project = await lookupIngestProject(requestedProject, providedKey)
  const auth = authorizeIngest(project, providedKey)
  if (!auth.ok)
    return json({ error: auth.error }, auth.status)

  const projectId = String(project.id)
  const projLimit = await rateLimit(`proj:${projectId}`, PROJECT_LIMIT, RATE_WINDOW_MS)
  if (!projLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(projLimit.retryAfter) })

  const ownerId = project?.owner_id == null ? null : Number(project.owner_id)
  const ownerPro = await isPro(ownerId)
  const outcome = await storeIngestEvent(project, projectId, ownerPro, body, parsed.value, request)
  return json(outcome.body, outcome.status, outcome.headers)
}

route.post('/errors', errorIngest).skipCsrf()
route.post('/api/errors', errorIngest).skipCsrf()

/**
 * `POST /api/errors/batch`: replay an offline desktop/mobile outbox in one
 * HTTP round-trip (up to 25 events). Shares the exact same auth, rate-limit,
 * metering, scrubbing, and issue-rollup pipeline as `POST /api/errors`.
 */
async function errorBatchIngest(request: any): Promise<Response> {
  const maxBatchBytes = MAX_BODY_BYTES * 2
  const declaredLen = Number(request.headers?.get('content-length') || 0)
  if (declaredLen > maxBatchBytes)
    return json({ error: 'payload too large' }, 413)

  const body = request.jsonBody ?? {}
  if (Buffer.byteLength(JSON.stringify(body)) > maxBatchBytes)
    return json({ error: 'payload too large' }, 413)
  const parsed = parseBatchEnvelope(body, headerIngestKey(request.headers))
  if (!parsed.ok)
    return json({ error: parsed.error }, 400)

  const ip = clientIp(request)
  const ipLimit = await rateLimit(`ip:${ip}`, IP_LIMIT, RATE_WINDOW_MS)
  if (!ipLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(ipLimit.retryAfter) })

  const { providedKey, requestedProject, events } = parsed.value
  const project = await lookupIngestProject(requestedProject, providedKey)
  const auth = authorizeIngest(project, providedKey)
  if (!auth.ok)
    return json({ error: auth.error }, auth.status)

  const projectId = String(project.id)
  const projLimit = await rateLimit(`proj:${projectId}`, PROJECT_LIMIT, RATE_WINDOW_MS)
  if (!projLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(projLimit.retryAfter) })

  const ownerId = project?.owner_id == null ? null : Number(project.owner_id)
  const ownerPro = await isPro(ownerId)
  const issues: string[] = []
  let accepted = 0
  let sampled = 0
  let lastHeaders: Record<string, string> | undefined

  for (const item of events) {
    const outcome = await storeIngestEvent(project, projectId, ownerPro, item.body, item.envelope, request)
    if (outcome.headers)
      lastHeaders = outcome.headers
    if (outcome.status === 201 && typeof outcome.body.issue === 'string') {
      accepted++
      issues.push(outcome.body.issue)
    }
    else if (outcome.body.sampled) {
      sampled++
    }
  }

  return json({ ok: true, accepted, sampled, issues }, 202, lastHeaders)
}

route.options('/errors/batch', () => new Response(null, { status: 204, headers: CORS }))
route.options('/api/errors/batch', () => new Response(null, { status: 204, headers: CORS }))
route.post('/errors/batch', errorBatchIngest).skipCsrf()
route.post('/api/errors/batch', errorBatchIngest).skipCsrf()

// ---------------------------------------------------------------------------
// Session ingest (release health)
// ---------------------------------------------------------------------------

/**
 * `POST /sessions`: one row per app launch from the mobile and desktop SDKs, the
 * denominator for crash-free sessions. Authenticated by the ingest key exactly
 * like `/errors`, and accepts a batch so a device coming back online replays its
 * whole queue in one request.
 *
 * Not metered against the plan: a session is not an event, and charging for
 * the denominator would make measuring crashes cost more than having them.
 */
async function sessionIngest(request: any): Promise<Response> {
  const declaredLen = Number(request.headers?.get('content-length') || 0)
  if (declaredLen > 64 * 1024)
    return json({ error: 'payload too large' }, 413)
  const body = request.jsonBody ?? {}
  if (Buffer.byteLength(JSON.stringify(body)) > 64 * 1024)
    return json({ error: 'payload too large' }, 413)
  const key = request.headers?.get('x-bughq-key') || body.key
  if (!key)
    return json({ error: 'invalid ingest key' }, 401)

  const ip = clientIp(request)
  const ipLimit = await rateLimit(`sess-ip:${ip}`, IP_LIMIT, RATE_WINDOW_MS)
  if (!ipLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(ipLimit.retryAfter) })

  const project = ((await db.unsafe(
    'SELECT id, ingest_key, is_active FROM projects WHERE ingest_key = $1 LIMIT 1',
    [String(key)],
  ))?.[0] ?? null) as { id: string, ingest_key: string | null, is_active: boolean | null } | null
  const auth = authorizeIngest(project, String(key))
  if (!auth.ok || !project)
    return json({ error: auth.ok ? 'unknown project' : auth.error }, auth.ok ? 404 : auth.status)
  const projectId = String(project.id)

  const projLimit = await rateLimit(`sess-proj:${projectId}`, PROJECT_LIMIT * 4, RATE_WINDOW_MS)
  if (!projLimit.ok)
    return json({ error: 'rate limited' }, 429, { 'Retry-After': String(projLimit.retryAfter) })

  const sessions = parseSessions(body)
  if (sessions.length)
    await recordSessions(projectId, sessions)
  return json({ ok: true, accepted: sessions.length }, 202)
}

route.options('/sessions', () => new Response(null, { status: 204, headers: CORS }))
route.post('/sessions', sessionIngest).skipCsrf()
route.post('/api/sessions', sessionIngest).skipCsrf()

// ---------------------------------------------------------------------------
// Issues API (dashboard)
// ---------------------------------------------------------------------------

route.get('/api/projects/{projectId}/issues', async (request: any) => {
  const projectId = request.params.projectId
  // A person who can see the project, or a read key issued for it (#19).
  const access = await projectReadAccess(request, projectId)
  if (!access.ok)
    return json({ error: access.error }, access.status)
  const status = request.query?.status
  const cols = 'id, title, culprit, error_type, level, status, count, first_seen, last_seen'
  const issues = status
    ? await db.unsafe(
        `SELECT ${cols} FROM issues WHERE project_id = $1 AND status = $2 ORDER BY last_seen DESC LIMIT 100`,
        [projectId, status],
      )
    : await db.unsafe(
        `SELECT ${cols} FROM issues WHERE project_id = $1 ORDER BY last_seen DESC LIMIT 100`,
        [projectId],
      )
  return json({ issues: issues ?? [] })
})

route.get('/api/issues/{issueId}', async (request: any) => {
  const issueId = request.params.issueId
  // The issue is read before anyone is authorised, and returned only after.
  // Answering 404 for a missing id before checking the caller would tell an
  // unauthenticated one which issue ids exist, so: fetch, authorise against
  // the issue's project (an empty id when there is none, which no key and no
  // user can read), then answer.
  const issue = (await db.unsafe('SELECT * FROM issues WHERE id = $1 LIMIT 1', [issueId]))?.[0]
  const access = await projectReadAccess(request, issue ? String(issue.project_id) : '')
  if (!access.ok)
    return json({ error: access.error }, access.status)
  if (!issue)
    return json({ error: 'not found' }, 404)
  const events = await db.unsafe(
    'SELECT * FROM error_events WHERE issue_id = $1 ORDER BY timestamp DESC LIMIT 25',
    [issueId],
  )
  return json({ issue, events: events ?? [] })
})

/**
 * The only statuses an issue may hold. Both the JSON endpoint and the form
 * endpoint validate against this, and the ingest's regression branch depends on
 * 'resolved' being spelled exactly this way.
 */
route.post('/api/issues/{issueId}/resolve', async (request: any) => {
  if (!sameOrigin(request))
    return json({ error: 'forbidden' }, 403)
  const issueId = request.params.issueId
  const user = await userFromRequest(request)
  if (!user)
    return json({ error: 'unauthorized' }, 401)
  if (!(await ownsIssue(user, issueId)))
    return json({ error: 'not found' }, 404)
  // Validated against the same whitelist as the form endpoint below. This one
  // wrote request.jsonBody.status straight into the column: any string at all
  // became an issue's status, and since every filter tab queries `status = ...`
  // (dashboard.stx) a typo or a probe silently removed the issue from
  // Unresolved, Resolved AND the ingest's regression check, which only reopens
  // rows reading exactly 'resolved'. Unreachable from any tab, and no longer
  // able to alert.
  // Snooze branch. `{ snooze: '1h' }` hides the issue until then; `{ snooze:
  // null }` wakes it now. Snooze is a COLUMN, not a status — a snoozed issue is
  // still unresolved, so nothing has to remember what to restore it to, and
  // expiry is a WHERE predicate rather than a job that could die and hide an
  // issue forever.
  if ('snooze' in (request.jsonBody ?? {})) {
    const key = request.jsonBody.snooze
    if (key === null) {
      await db.unsafe('UPDATE issues SET snoozed_until = NULL WHERE id = $1', [issueId])
      return json({ ok: true, snoozed_until: null })
    }
    const until = snoozedUntil(key)
    if (!until)
      return json({ error: 'invalid snooze duration' }, 400)
    // Computed here rather than accepting a client timestamp: a caller could
    // otherwise snooze an issue until the year 3000 and remove it from every
    // tab permanently.
    // Snoozing implies the issue is open. Doing this in one statement keeps a
    // snoozed row from ever being simultaneously resolved or ignored, which is
    // what lets the Snoozed and Ignored tabs stay disjoint without a constraint.
    await db.unsafe(
      `UPDATE issues SET snoozed_until = $1, status = 'unresolved' WHERE id = $2`,
      [until, issueId],
    )
    return json({ ok: true, snoozed_until: until })
  }

  const status = request.jsonBody?.status ?? 'resolved'
  if (!isIssueStatus(status))
    return json({ error: 'invalid status' }, 400)
  // Any status change clears the snooze. Without this a resolved issue could
  // still carry a future snoozed_until and reappear on the Snoozed tab, which
  // is meant to hold open work only.
  await db.unsafe('UPDATE issues SET status = $1, snoozed_until = NULL WHERE id = $2', [status, issueId])
  return json({ ok: true, status })
}).skipCsrf()

// Form-friendly status change used by the issue detail page's Resolve/Ignore/
// Reopen buttons. Plain HTML form POST (no JS) -> 302 back to the issue, so the
// page reflects the new status on reload.
route.post('/issue/{issueId}/status', async (request: any) => {
  if (!sameOrigin(request))
    return json({ error: 'forbidden' }, 403)
  const issueId = request.params.issueId
  const to = request.query?.to ?? request.jsonBody?.to ?? 'resolved'
  if (!isIssueStatus(to))
    return json({ error: 'invalid status' }, 400)
  const user = await userFromRequest(request)
  if (!user)
    return json({ error: 'unauthorized' }, 401)
  if (!(await ownsIssue(user, issueId)))
    return json({ error: 'not found' }, 404)
  await db.unsafe('UPDATE issues SET status = $1 WHERE id = $2', [to, issueId])
  return new Response(null, {
    status: 302,
    headers: { Location: `/issue/${encodeURIComponent(issueId)}`, ...CORS },
  })
}).skipCsrf() // plain HTML form POST from the issue page (no CSRF cookie)

// ---------------------------------------------------------------------------
// Triage API (machine-to-machine)
// ---------------------------------------------------------------------------

// Change the status of one issue, or of up to MAX_BULK_TRIAGE of them, in a
// project. For whatever closes issues without a person at the keyboard: a
// release pipeline resolving what it shipped a fix for, an agent that has
// verified one. Authorised by an API token carrying `issues:triage`
// (app/Support/access.ts), sent as `Authorization: Bearer`, or by a signed-in
// owner or member, who can already do this from the issue page.
//
// The project is in the path, the caller must be able to access it, and the
// statement below is scoped to it, so an id from another project is reported
// as missing: the same answer an id that does not exist gets.
//
// Resolving through here is the same act as pressing Resolve: the status is
// set and any snooze is cleared, and an issue that occurs again afterwards is
// reopened by the ingest as a regression.
async function changeIssueStatuses(request: any, projectId: string, ids: string[], status: unknown): Promise<{ response: Response, updated: string[] }> {
  if (!sameOrigin(request))
    return { response: json({ error: 'forbidden' }, 403), updated: [] }
  const access = await projectTriageAccess(request, projectId)
  if (!access.ok)
    return { response: json({ error: access.error }, access.status), updated: [] }
  if (!isIssueStatus(status))
    return { response: json({ error: 'invalid status' }, 400), updated: [] }

  const placeholders = ids.map((_, index) => `$${index + 3}`).join(', ')
  const rows = await db.unsafe(
    `UPDATE issues SET status = $1, snoozed_until = NULL
     WHERE project_id = $2 AND id IN (${placeholders})
     RETURNING id`,
    [status, projectId, ...ids],
  )
  const updated = (rows ?? []).map((row: any) => String(row.id))
  const missing = ids.filter(id => !updated.includes(id))
  return { response: json({ ok: true, status, updated, missing }), updated }
}

route.post('/api/projects/{projectId}/issues/{issueId}/status', async (request: any) => {
  const issueId = String(request.params.issueId ?? '')
  const ids = bulkIssueIds([issueId])
  if (!ids)
    return json({ error: 'invalid issue id' }, 400)
  const status = request.jsonBody?.status ?? 'resolved'
  const { response, updated } = await changeIssueStatuses(request, String(request.params.projectId ?? ''), ids, status)
  if (response.status !== 200)
    return response
  // One issue asked for, so one that is not this project's is a 404 rather
  // than a 200 carrying an empty list.
  if (!updated.includes(issueId))
    return json({ error: 'not found' }, 404)
  return json({ ok: true, issue: { id: issueId, status } })
}).skipCsrf()

route.post('/api/projects/{projectId}/issues/status', async (request: any) => {
  const ids = bulkIssueIds(request.jsonBody?.ids)
  if (!ids)
    return json({ error: `ids must be a list of 1 to ${MAX_BULK_TRIAGE} issue ids` }, 400)
  const { response } = await changeIssueStatuses(request, String(request.params.projectId ?? ''), ids, request.jsonBody?.status ?? 'resolved')
  return response
}).skipCsrf()

// ---------------------------------------------------------------------------
// SDK + health
// ---------------------------------------------------------------------------

// Registered twice, and both are load-bearing.
//
// The public origin routes `/api/*` to this server and EVERYTHING else to the
// web app, so a bare GET like `/sdk.js` never arrives here in production — it
// reaches the page handler, finds no page, and answers the 404 HTML document.
// Verified against bughq.org: `GET /sdk.js` returned `text/html` where a
// customer's browser expected JavaScript, so every snippet this app generates
// for a `javascript` project has been loading an error page. `/health` and
// `/join/{token}` were unreachable the same way.
//
// POSTs are unaffected, which is why ingest itself was fine: `POST /errors`
// answers correctly on the public origin today.
//
// The bare paths stay for direct access to this server (local dev, the health
// probe on the box, anything talking to :3108) — they cost nothing and removing
// them would break those.
function sdkScript(request: any): Response {
  // The PUBLIC origin, not the request's. Behind the reverse proxy `request.url`
  // is the loopback address the proxy dialled, so this baked
  // `fetch('http://127.0.0.1:3023/errors')` into the script served to real
  // browsers — verified on bughq.org, which is a URL a customer's machine can
  // only ever fail to reach. ingestUrl() is APP_URL in production and the local
  // ingest port in dev; the request origin stays as the last resort for a
  // deployment that configures neither.
  const origin = ingestUrl() || new URL(request.url).origin
  // eslint-disable pickier/no-unused-vars -- the string below is the browser SDK source (a template literal), not real declarations; pickier's token scan misreads its `var`/`function` tokens.
  const script = `(function(){
  var s=document.currentScript,project=s&&s.getAttribute('data-project'),key=s&&s.getAttribute('data-key');
  if(!key)return;
  var release=s&&s.getAttribute('data-release'),env=s&&s.getAttribute('data-environment'),fw=s&&s.getAttribute('data-framework');
  function report(err,extra){try{
    var e=err&&err.error?err.error:err;
    fetch('${origin}/errors',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json','X-BugHQ-Key':key},
      body:JSON.stringify({project:project||undefined,type:(e&&e.name)||'Error',message:(e&&e.message)||String(e),
        stack:e&&e.stack,url:location.href,release:release||undefined,environment:env||undefined,
        framework:fw||'script',timestamp:new Date().toISOString(),
        sdk:{name:'bughq.js.loader',version:'0.2.0'},extra:extra||null})});
  }catch(_){}}
  window.addEventListener('error',function(ev){report(ev)});
  window.addEventListener('unhandledrejection',function(ev){report(ev.reason||ev)});
  window.bughq={capture:function(err,extra){report(err,extra)}};
})();`
  return new Response(script, {
    headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...CORS },
  })
}

function desktopSdkScript(request: any): Response {
  const origin = ingestUrl() || new URL(request.url).origin
  return new Response(buildDesktopSdkScript(origin), {
    headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...CORS },
  })
}

route.get('/sdk.js', sdkScript)
route.get('/api/sdk.js', sdkScript)
route.get('/desktop-sdk.js', desktopSdkScript)
route.get('/api/desktop-sdk.js', desktopSdkScript)

/**
 * SDK heartbeat. "A client for this project loaded and identified itself."
 *
 * This exists because an empty dashboard is otherwise unfalsifiable: a project
 * with no issues looks identical whether the app is healthy or the SDK never
 * ran — wrong key, blocked by CORS, module gated off, a build shipped without
 * the env var. Every one of those reads as "nothing is broken".
 *
 * Deliberately NOT an event. It is not metered against the plan's event
 * allowance, creates no issue, and carries no URL, user or session — only which
 * SDK, which version, which environment and which release. At most one per
 * browser per day, and the SDK ignores the response entirely.
 *
 * Authorised by ingest key alone, exactly like POST /errors, and answers 204 in
 * every case including an unknown key: a heartbeat that told a caller whether a
 * key was valid would be a free oracle for guessing keys.
 */
async function sdkHello(request: any): Promise<Response> {
  const body = request.jsonBody ?? {}
  const key = request.headers?.get('x-bughq-key') ?? body.key ?? null
  const ip = clientIp(request)
  // Same limiter as the ingest, its own bucket. Generous because a healthy
  // fleet sends one per browser per day; tight enough that this cannot be used
  // to enumerate keys.
  const limit = await rateLimit(`hello:${ip}`, 60, RATE_WINDOW_MS)
  if (!limit.ok)
    return new Response(null, { status: 204, headers: CORS })

  if (key) {
    try {
      await db.unsafe(
        `UPDATE projects SET last_sdk_at = NOW(), last_sdk_name = $2, last_sdk_version = $3,
                             last_environment = $4, last_release = $5
          WHERE ingest_key = $1`,
        [
          String(key),
          col255(String(body.sdk?.name ?? '')).slice(0, 64) || null,
          col255(String(body.sdk?.version ?? '')).slice(0, 32) || null,
          col255(String(body.environment ?? '')).slice(0, 64) || null,
          col255(String(body.release ?? '')).slice(0, 128) || null,
        ],
      )
    }
    catch (err) {
      // Bookkeeping must never fail a client's boot path.
      console.error('[hello] could not record heartbeat:', err instanceof Error ? err.message : err)
    }
  }
  // 204 regardless — see the note above about not confirming keys.
  return new Response(null, { status: 204, headers: CORS })
}

route.post('/sdk/hello', sdkHello).skipCsrf()
route.post('/api/sdk/hello', sdkHello).skipCsrf()

// Same reachability split as /sdk.js above: /api/health is the one an uptime
// check on the public origin can actually see.
//
// These used to answer a literal `{ status: 'ok' }`, which is an endpoint that
// cannot fail — 200 with the database down and every page 500ing. See
// app/Support/health.ts for what replaced it and why.
route.get('/health', () => healthResponse())
route.get('/api/health', () => healthResponse())
