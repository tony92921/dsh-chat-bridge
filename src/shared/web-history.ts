/** Ephemeral website list metadata. It never implies message history was imported. */
import { isPlainObject } from '../import/guard'
import { errCode, ok, type Result } from './errors'

/**
 * One "load more" is a bounded push, not an attempt at full pagination.
 *
 * Measured on the real page: a batch of ~99 rows arrives ~2.5s after the scroll and
 * pushes the end ~4000px further down, so catching up needs several reaches per
 * batch. The caps keep an explicit request from turning into an unbounded crawl of
 * someone's account: at most `reachRounds` scrolls, and at most `settleAttempts`
 * waits of `settleDelay` ms for the website to deliver.
 */
export const WEB_HISTORY_LIMITS = {
  items: 5000, bytes: 1024 * 1024, title: 1024, group: 32,
  reachRounds: 4, settleAttempts: 6, settleDelay: 600,
} as const
/**
 * One conversation row.
 *
 * `group` is the timeline header the row sits under *on the webpage* — 今天,
 * 昨天, 7 天内, 30 天内, or a month for anything older. It is copied verbatim
 * rather than derived, because the row itself carries no date: the webpage does
 * the calendar arithmetic and prints the answer, so the only honest source for
 * "which section is this row in" is that printed answer. An empty or absent
 * group means the row was rendered outside a timeline section (a pinned row, for
 * instance), and it is shown without a header.
 *
 * `pinned` is present only for a row the page shows in its pinned section, and
 * only ever as `true`. It decides which action the row menu offers — 置顶 or
 * 取消置顶 — so "absent" must mean "not known to be pinned" rather than "false
 * was reported": a mirror that cannot see the pinned section must not offer to
 * unpin everything.
 */
export interface WebHistoryItem { url: string; title: string; group?: string; pinned?: true }
export interface WebHistoryPage {
  scope: 'loaded-sidebar'
  phase: 'ready' | 'loading' | 'signed-out' | 'sidebar-closed'
  pageUrl: string
  items: WebHistoryItem[]
  loadingMore: boolean
}

/** Accept only the session routes observed in the supported official render code. */
export function webConversationUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.origin !== 'https://chat.deepseek.com' || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '' || !/^\/a\/[\w-]{1,128}\/s\/[\w-]{1,128}$/.test(url.pathname)) return undefined
    return url.href === value ? value : undefined
  } catch { return undefined }
}

/** Validate the guest boundary again; errors never carry guest text or unknown field names. */
function invalid(): Result<never> { return errCode('WEB_HISTORY_UNSUPPORTED', 'guest history metadata is unsupported') }

export function validateWebHistory(value: unknown): Result<WebHistoryPage> {
  if (!isPlainObject(value) || Object.keys(value).some(key => !['scope', 'phase', 'pageUrl', 'items', 'loadingMore'].includes(key))
    || value.scope !== 'loaded-sidebar' || typeof value.phase !== 'string' || !['ready', 'loading', 'signed-out', 'sidebar-closed'].includes(value.phase)
    || typeof value.pageUrl !== 'string' || typeof value.loadingMore !== 'boolean' || !Array.isArray(value.items)) return invalid()
  try {
    const url = new URL(value.pageUrl)
    if (url.origin !== 'https://chat.deepseek.com' || url.username !== '' || url.password !== ''
      || url.search !== '' || url.hash !== '' || url.href !== value.pageUrl || value.pageUrl.length > 512) return invalid()
  } catch { return invalid() }
  if (value.items.length > WEB_HISTORY_LIMITS.items) return errCode('WEB_HISTORY_TOO_LARGE', 'history list exceeds item limit')
  const urls = new Set<string>()
  const items: WebHistoryItem[] = []
  for (const item of value.items) {
    if (!isPlainObject(item) || Object.keys(item).some(key => !['url', 'title', 'group', 'pinned'].includes(key))
      || typeof item.url !== 'string' || webConversationUrl(item.url) === undefined || urls.has(item.url)
      || typeof item.title !== 'string' || item.title.trim() === '' || item.title.length > WEB_HISTORY_LIMITS.title) return invalid()
    // The section label is optional: a row rendered outside a timeline section
    // (a pinned conversation, say) has no header, and inventing one would put it
    // under a date it does not belong to.
    const group: unknown = item.group
    if (group !== undefined && (typeof group !== 'string' || group.trim() === '' || group.length > WEB_HISTORY_LIMITS.group)) return invalid()
    // `pinned` is a flag that only ever arrives as `true`; absence means the page
    // did not report the row as pinned, which is the safe direction — the menu then
    // offers 置顶 rather than 取消置顶.
    const pinned: unknown = item.pinned
    if (pinned !== undefined && pinned !== true) return invalid()
    urls.add(item.url)
    // `exactOptionalPropertyTypes`: the keys are either present with a value or
    // absent, never present as undefined.
    const entry: WebHistoryItem = { url: item.url, title: item.title }
    if (group !== undefined) entry.group = group
    if (pinned === true) entry.pinned = true
    items.push(entry)
  }
  if (value.phase !== 'ready' && items.length > 0) return invalid()
  const page: WebHistoryPage = { scope: 'loaded-sidebar', phase: value.phase as WebHistoryPage['phase'],
    pageUrl: value.pageUrl, items, loadingMore: value.loadingMore }
  if (new TextEncoder().encode(JSON.stringify(page)).byteLength > WEB_HISTORY_LIMITS.bytes) {
    return errCode('WEB_HISTORY_TOO_LARGE', 'history metadata exceeds byte limit')
  }
  return ok(page)
}
