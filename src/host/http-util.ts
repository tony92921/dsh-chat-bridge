/**
 * Shared host HTTP helpers for the loopback-only plugin routes.
 *
 * Both the guest engine routes and the session snapshot routes must stay
 * reachable only from the local GUI frame: the session routes carry the user's
 * saved login, so any non-loopback caller is refused before a body is read.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** One exact-path web server route. */
export interface WebServerRoute {
  kind: 'exact'
  path: string
  handler(req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

/** True for the loopback addresses the local GUI frame can originate from. */
export function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Refuse a non-loopback caller; returns false when the request was answered. */
export function loopbackGuard(req: IncomingMessage, res: ServerResponse): boolean {
  const address = typeof req.socket.remoteAddress === 'string' ? req.socket.remoteAddress : undefined
  if (isLoopback(address)) return true
  writeJson(res, 403, { ok: false, error: 'loopback only' })
  return false
}

/** Write a JSON response body. */
export function writeJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

/** Read a JSON request body as a plain object; malformed/oversized reads as {}. */
export function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > 64 * 1024) { reject(new Error('request body too large')); req.destroy() }
    })
    req.on('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        resolve(typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {})
      } catch { reject(new Error('invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

/** String field accessor; undefined for anything that is not a string. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** Boolean field accessor; undefined for anything that is not a boolean. */
export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}
