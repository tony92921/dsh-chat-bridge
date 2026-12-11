#!/usr/bin/env node
/**
 * Post-restart route-surface probe for dsh-chat-bridge.
 *
 * After a full DSH restart, run:  node scripts/probe-architecture.mjs
 *
 * Answers one question: is the running DSH serving THIS build (renderer-owned
 * native browser guest, host half limited to the login snapshot), or an older
 * build whose host engine still exposes the /state, /evaluate, ... routes?
 *
 * Decisive markers:
 *
 *   NEW build  POST /session/restore {}                      -> 400 JSON (route live)
 *   NEW build  POST /session/restore {partition: valid}      -> 200 JSON {ok:true,...}
 *   NEW build  GET  /state | POST /evaluate                  -> 401/404 (route removed)
 *   OLD build  GET  /state                                   -> 200 JSON engine state
 *   OLD build  POST /session/restore                         -> 401 bare "unauthorized"
 *
 * Optional: pass a base URL as argv[2] (default http://127.0.0.1:19387).
 */
const base = process.argv[2] ?? 'http://127.0.0.1:19387'
const routes = [
  { path: '/api/dsh-chat-bridge/session/restore', method: 'POST', body: {} },
  { path: '/api/dsh-chat-bridge/session/restore', method: 'POST', body: { partition: 'dsh-sidebar-browser-0000abcd' } },
  { path: '/api/dsh-chat-bridge/state', method: 'GET' },
  { path: '/api/dsh-chat-bridge/evaluate', method: 'POST', body: { script: '1+1' } },
]

const probes = routes.map(async ({ path, method, body }) => {
  const options = { method, headers: { 'content-type': 'application/json' } }
  if (body !== undefined) options.body = JSON.stringify(body)
  const res = await fetch(base + path, options)
  const ct = res.headers.get('content-type') ?? ''
  const text = await res.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    // non-JSON body (catch-all, plain-text denial)
  }
  return { path, method, body, status: res.status, ct, text, parsed }
})

const results = await Promise.all(probes)
for (const r of results) {
  const detail = r.parsed !== null
    ? JSON.stringify(r.parsed).slice(0, 220)
    : `content-type=${r.ct} bytes=${r.text.length} head=${r.text.slice(0, 24).replace(/[^\x20-\x7E]/g, '.')}`
  console.log(`${r.method} ${r.path} ${r.body === undefined ? '' : JSON.stringify(r.body)}\n  -> ${r.status} ${r.ct}\n  ${detail}`)
}

const [badBody, goodBody, state, evaluate] = results
const snapshotRouteLive = badBody !== undefined && badBody.status === 400 && badBody.parsed !== null
// The host half of this build cannot reach Electron, so a reachable snapshot
// route answers 200 with ok:false and an `error` note while still carrying the
// storage/cookie string it did restore. Shape, not ok, is the marker.
const snapshotRouteAnswers = goodBody !== undefined && goodBody.status === 200 && goodBody.parsed !== null
  && Array.isArray(goodBody.parsed.storage) && typeof goodBody.parsed.savedAt === 'string'
const engineRoutesGone = [state, evaluate].every(r => r !== undefined && (r.status === 401 || r.status === 404))
const engineRoutesLive = state !== undefined && state.status === 200 && state.parsed !== null

let verdict
if (engineRoutesLive) verdict = 'STALE (an older host build with the engine routes is live)'
else if (snapshotRouteLive && snapshotRouteAnswers && engineRoutesGone) verdict = 'NEW (renderer-only guest build is live; host half serves the login snapshot only)'
else verdict = 'inconclusive (no decisive marker observed)'
console.log(`\nVERDICT: ${verdict}`)
