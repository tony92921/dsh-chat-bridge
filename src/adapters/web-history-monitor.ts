/** One cancellable read at a time; rows already seen survive a narrower read, and nothing is persisted. */
import type { ArchiveError, Result } from '../shared/errors'
import { WEB_HISTORY_LIMITS } from '../shared/web-history'
import type { WebHistoryItem, WebHistoryPage } from '../shared/web-history'

/**
 * Read failures that mean "not readable yet", not "this page cannot be read".
 *
 * The distinguisher matters for the rows: a transient race keeps them and says
 * nothing, a real failure keeps them and reports the error.
 */
const TRANSIENT_READ_CODES = new Set(['WEB_HISTORY_UNAVAILABLE'])
/** How often a held monitor re-checks the page, in ms. */
export const WEB_HISTORY_RETRY_MS = 1000
/**
 * How often a loaded list is re-read, in ms.
 *
 * Deleting a conversation on the website is not a navigation, so nothing else
 * would ever ask again — and the reader watches this list to see their own
 * deletions land. It is a slow watch on purpose: the read is passive (already
 * rendered anchors, no scroll, no click, no request of our own) and an unchanged
 * answer wakes nobody.
 */
export const WEB_HISTORY_IDLE_MS = 30000

/**
 * Keep the rows the reader already has when a read renders fewer of them.
 *
 * Opening a conversation re-mounts the website's sidebar, and it re-mounts it with
 * its first batch only: measured on the real page, a list the reader had grown to
 * 1000+ rows snapped back to 100 the moment they clicked one of those rows.
 * Replacing rows with whatever is rendered *right now* is what did that. The read
 * is a window onto the list, not the list itself, so a window that is narrower
 * than what was already seen must not shorten anything.
 *
 * A narrower window and a deletion look the same from here, so they are told apart
 * by position: the page renders a contiguous run starting at the newest row, so a
 * row that is absent while rows *after* it are still rendered is gone for real,
 * and a row that is absent with nothing rendered after it was merely below the
 * window. That is what lets a conversation deleted on the website leave this list
 * without also throwing away every batch the reader had loaded.
 *
 * This is not a claim about the account: these are still only rows this mirror
 * once saw rendered, still ephemeral, still bounded by the documented item limit.
 * Nor does it invent ordering — the site lists newest first, so rows the fresh
 * read knows come first, and rows it has forgotten follow in the order they were
 * read.
 * @param previous - rows currently shown.
 * @param next - rows this read rendered.
 * @returns the rows to show.
 */
function mergeItems(previous: WebHistoryItem[], next: WebHistoryItem[]): WebHistoryItem[] {
  if (next.length === 0 || previous.length === 0) return pinnedFirst(next)
  const nextByUrl = new Map(next.map(item => [item.url, item]))
  // Nothing disappeared: the list only grew, and the page's own order is the truth.
  if (previous.every(item => nextByUrl.has(item.url))) return pinnedFirst(next.slice(0, WEB_HISTORY_LIMITS.items))
  // Where the rendered window ends in the list we already had.
  let lastRendered = -1
  for (const [index, item] of previous.entries()) if (nextByUrl.has(item.url)) lastRendered = index
  const rendered = new Set(previous.slice(0, lastRendered + 1).map(item => item.url))
  // Inside the window a missing row is a deletion; past its end a missing row is
  // simply not rendered yet.
  const kept = previous.filter(item => nextByUrl.has(item.url) || !rendered.has(item.url))
  const known = new Set(kept.map(item => item.url))
  const fresh = next.filter(item => !known.has(item.url))
  // Rows carried over from an earlier read keep their *newest* description when the
  // page rendered them again. That matters for `pinned` and `group`: both are
  // properties the reader changes while watching, and a stale one is not cosmetic —
  // a row that is still flagged pinned keeps offering 取消置顶 and keeps being sorted
  // to the top after it has been unpinned.
  const merged = [...fresh, ...kept.map(item => nextByUrl.get(item.url) ?? item)]
    .slice(0, WEB_HISTORY_LIMITS.items)
  return pinnedFirst(merged)
}

/**
 * Move the rows the page reports as pinned to the front, keeping their order.
 *
 * Applied on every merge path, including the "nothing disappeared" fast path. That
 * fast path is the common case — pinning a conversation does not remove anything, so
 * the read that follows it takes that branch directly — and leaving the reorder only
 * on the slow path is why a pinned row stayed in its old slot and the reader
 * reasonably concluded the pin had not taken effect.
 * @param items - the merged list.
 * @returns the list with pinned rows first.
 */
function pinnedFirst(items: WebHistoryItem[]): WebHistoryItem[] {
  const pinned = items.filter(item => item.pinned === true)
  if (pinned.length === 0) return items
  return [...pinned, ...items.filter(item => item.pinned !== true)]
}

export interface WebHistoryState {
  phase: WebHistoryPage['phase'] | 'paused' | 'unavailable' | 'error'
  items: WebHistoryItem[]
  /**
   * Rows the page itself rendered on the last successful read.
   *
   * Kept apart from `items`, which can hold more: after a conversation is opened
   * the site's sidebar comes back with its first batch only, so "did the site give
   * us anything new" has to be measured against the page, not against the mirror.
   */
  rendered: number
  refreshing: boolean
  loadingMore: boolean
  error?: ArchiveError
}
export interface WebHistoryPort {
  getSnapshot(): WebHistoryState
  subscribe(listener: () => void): () => void
  refresh(more?: boolean, expandSidebar?: boolean, source?: string): Promise<void>
  /**
   * Re-read the list because the reader pressed the refresh control.
   *
   * Unlike `refresh`, this is never dropped while another read is in flight — it is
   * remembered and runs as soon as that one finishes. A reader who presses
   * 刷新 / 重试 and sees nothing happen has no way to tell that from a broken button.
   * @param expandSidebar - permission to open the website's folded sidebar for the
   * duration of the read. Pressing the refresh control grants it, because a folded
   * sidebar is what the site restores after a reload. A *state change* the plugin
   * just performed does not: that read only needs the list that is already on
   * screen, and opening the sidebar would flip the reader's page for no reason.
   */
  resync(expandSidebar?: boolean): void
  /**
   * Drop one row the reader proved the website no longer has.
   *
   * Rows survive a narrower read (opening a conversation re-renders only the first
   * batch), which is the right call for a window — but it also means a
   * conversation deleted on the website would sit here forever. Only a fact may
   * remove a row, and clicking it is the fact: the site refuses the id.
   * @param url - the conversation URL the reader opened.
   */
  forget(url: string): void
  /**
   * Apply a pin/unpin the reader just performed, without re-reading the page.
   *
   * This exists because the reader compared it to deleting and was right to: a delete
   * updates the list directly (`forget`) and touches nothing else, while pinning was
   * re-reading the whole page — and a re-read is allowed to open and fold the
   * website's sidebar, so pinning flipped their page open and shut twice for a change
   * the plugin had *just performed itself*.
   *
   * The plugin already knows the outcome: it drove the website's own menu and the site
   * accepted it. Patching the one row is cheaper and more honest than asking the page
   * to describe its own state back. The row moves to the front, or out of the pinned
   * block, exactly as the site would draw it; its section label is left to the next
   * natural read rather than invented here.
   * @param url - the conversation that changed.
   * @param pinned - true if it is now pinned, false if it was unpinned.
   * @param group - the section heading the page now prints above that row, when the
   * reader observed it. This is what makes the row land in the right section instead
   * of merely being raised to the top of the one it was already in.
   */
  setPinned(url: string, pinned: boolean, group?: string): void
}
export class WebHistoryMonitor implements WebHistoryPort {
  /**
   * Extra "more" reads one gesture may chain while the page lags behind the rows
   * already shown.
   *
   * Opening a conversation re-mounts the site's sidebar with its first batch, so
   * the page can be ten batches behind the mirror. One read only asks for one
   * batch, and stopping there would make the button look broken: the reader would
   * have to press "load more" ten times with nothing visible happening before the
   * list grew again. Each read stays a single round trip, so no read runs long.
   */
  private static readonly CATCH_UP_ROUNDS = 16
  /**
   * How long a reader's refresh keeps re-checking for the list to appear.
   *
   * A reload reports `ready` when the document commits, which is measurably before
   * the site renders its conversation list. Ten seconds of one-second checks covers
   * the site's own fetch without turning the button into a poll: after that the list
   * falls back to the ordinary idle watch.
   */
  private static readonly RESYNC_SETTLE_MS = 10000
  private state: WebHistoryState = { phase: 'paused', items: [], rendered: 0, refreshing: false, loadingMore: false }
  private listeners = new Set<() => void>()
  private active = false
  private disposed = false
  private abort: AbortController | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  /** Rounds left in the current catch-up chain. */
  private catchUpLeft = 0
  /** Consecutive chained reads the page did not grow through. */
  private stagnantReads = 0
  /** Whether the read that just finished wants to ask the page for another batch. */
  private chainMore = false
  /** A reader's explicit resync that still has to happen, possibly mid-read. */
  private resyncPending = false
  /**
   * Until when a reader's refresh keeps asking for the list to appear.
   *
   * The reload's `ready` fires on document commit, before the site renders its
   * conversation list, so the read that follows legitimately comes back with
   * nothing. This is the deadline for retrying that case quickly rather than
   * waiting out the idle watch.
   */
  private resyncArmed = 0
  /** Whether the last read found rows on the page — not whether the mirror has any. */
  private settleSawRows = false
  /** The phase that same read reported, so "nothing to show" can still end the window. */
  private settleSawPhase: WebHistoryPage['phase'] | undefined

  constructor(private readonly read: (more: boolean, signal: AbortSignal, expandSidebar: boolean) => Promise<Result<WebHistoryPage>>) {}
  getSnapshot = (): WebHistoryState => this.state
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private patch(state: WebHistoryState): void {
    if (this.disposed || JSON.stringify(state) === JSON.stringify(this.state)) return
    this.state = state
    for (const listener of this.listeners) listener()
  }
  forget(url: string): void {
    if (this.disposed || !this.state.items.some(item => item.url === url)) return
    this.patch({ ...this.state, items: this.state.items.filter(item => item.url !== url) })
  }
  setPinned(url: string, pinned: boolean, group?: string): void {
    if (this.disposed || !this.state.items.some(item => item.url === url)) return
    const changed: WebHistoryItem[] = this.state.items.map(item => {
      if (item.url !== url) return item
      if (!pinned) {
        // Unpinning drops the flag *and* the old section label. The page puts the row
        // back under a timeline heading, and the reader reports which one; keeping
        // 置顶 on it would file it under the section it just left.
        const { pinned: _wasPinned, group: _wasGroup, ...rest } = item
        return group !== undefined ? { ...rest, group } : rest
      }
      // Pinning moves the row into the pinned section, whose heading the page prints.
      // Carrying it is the difference between "first row of 今天" and "the pinned
      // conversation": without the heading the row is raised inside the section it was
      // already in, which is what the reader saw.
      return group !== undefined ? { ...item, pinned: true as const, group } : { ...item, pinned: true as const }
    })
    // A pinned row leads, matching the page: that is the whole visible effect of
    // pinning, and it has to be visible without a round trip.
    const ordered = pinned
      ? [...changed.filter(item => item.url === url), ...changed.filter(item => item.url !== url)]
      : changed
    this.patch({ ...this.state, items: ordered })
  }
  pause(phase: 'paused' | 'loading' | 'unavailable', clear = true): void {    this.active = false
    this.abort?.abort()
    this.abort = undefined
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.catchUpLeft = 0
    this.stagnantReads = 0
    this.chainMore = false
    this.patch({ phase, items: clear ? [] : this.state.items, rendered: clear ? 0 : this.state.rendered,
      refreshing: false, loadingMore: false })
  }
  /**
   * Stop reading without dropping what is already on screen.
   *
   * For a page that is merely re-loading: the rows did not become wrong, they
   * became momentarily unreadable, and clearing them makes the list blink empty
   * and refill on every navigation (clicking a conversation did exactly that).
   * A cleared list is still correct for a real exit — that is what `pause` is for.
   *
   * A hold is always transient: the caller reports whatever the page is doing right
   * now, and will report something else the moment it changes. So while held, the
   * monitor keeps its own timer alive, because nothing else is guaranteed to wake it
   * up again — the carrier only patches on submit, and the reader cannot wait for a
   * transition that may never come. Without this, one `loading` on an empty list
   * stopped every future read, automatic or explicit, and the sidebar sat there
   * saying "open Chat to refresh" with a button that did nothing.
   * @param phase - the transient phase to report.
   */
  hold(phase: 'loading' | 'paused' | 'unavailable'): void {
    this.pause(phase, false)
    // `pause` cleared `active`; the hold timer is only useful if the monitor is
    // willing to read when it fires, so the wake-up is restored here.
    this.active = !this.disposed
    this.schedule(WEB_HISTORY_RETRY_MS)
  }
  resume(): void {
    if (this.disposed) return
    // Already reading: let the read decide what happens next.
    if (this.active) return
    this.active = true
    void this.refresh(false, false)
  }
  /** Arm the next read. Ignored when disposed, so teardown never leaves a timer. */
  private schedule(delay: number | undefined, more = false): void {
    if (delay === undefined || this.disposed) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    // A retry armed inside a reader's refresh window inherits that permission — but
    // only while the list is still folded.
    //
    // The site restores its folded sidebar on reload, so a retry with no permission
    // reads `sidebar-closed` forever and the list never comes back. That is why the
    // permission exists. What the reader's own report showed is the other half: the
    // retries kept firing every second with `saw=loading`, and each one opened and
    // folded the box again — a dozen reads, a dozen flicks, from one press. `loading`
    // means the list is *already open* and still rendering; expanding it again is not
    // what unblocks it, and each press toggles the control it just found.
    //
    // So the permission is narrowed to the state that actually needs it: the last
    // read must have said the list is folded. `sidebar-closed` cannot deadlock —
    // every retry in that state carries the permission, so the first one that finds
    // the box shut opens it. A `loading` read is left to finish rendering on its own.
    const expand = !more && this.resyncArmed > Date.now() && this.settleSawPhase === 'sidebar-closed'
    this.timer = setTimeout(() => { void this.refresh(more, expand) }, delay)
  }
  /**
   * How long to wait before reading again, or `undefined` to stop.
   *
   * An empty list is watched closely: the reader is looking at nothing and
   * something may still arrive (signing in, the website finishing its own first
   * render). A list with rows is stable, but not frozen — the reader deletes
   * conversations on the website, and this list is where they expect that to show
   * up, so it is re-read slowly. The read is passive: the page's already-rendered
   * anchors only, no scroll, no click, no request of our own, and an unchanged
   * answer notifies nobody.
   * @param more - whether the read that just finished was an explicit gesture.
   * @returns the delay in ms, or `undefined` for "do not read again on your own".
   */
  private nextDelay(more: boolean): number | undefined {
    if (more) return 800
    // A folded sidebar is not an empty list, and it will not fix itself: the site
    // keeps that preference, so a read from here answers `sidebar-closed` for as
    // long as nobody presses anything. Watching slowly is the honest response — the
    // rows are still the rows, and the reader's own gesture (refresh, or expanding
    // the sidebar) is what asks the page again with permission to open it.
    if (this.state.items.length === 0) return this.state.phase === 'error' ? undefined : 1000
    return WEB_HISTORY_IDLE_MS
  }
  async refresh(more = false, expandSidebar = false): Promise<void> {
    if (this.disposed || this.abort !== undefined) return
    // An explicit request is the reader asking, and a reader clicking a button that
    // silently does nothing has no way to tell that from a broken feature. So a
    // "more" request wakes a held monitor instead of being dropped. It does not
    // wake a *paused* one: that phase means the reader left chat mode, and reading
    // their account from a panel nobody is looking at is exactly what pause is for.
    if (!this.active) {
      if (!more || this.state.phase === 'paused') return
      this.active = true
    }
    if (this.timer !== undefined) clearTimeout(this.timer)
    const abort = new AbortController()
    this.abort = abort
    this.chainMore = false
    // A gesture that finds the page behind the rows already shown needs one batch
    // per read, so it is allowed to chain; a plain read never scrolls the page.
    if (more && this.catchUpLeft === 0) this.catchUpLeft = WebHistoryMonitor.CATCH_UP_ROUNDS
    // Do not make the list flicker on every background poll.
    if (more) this.patch({ ...this.state, refreshing: true })
    try {
      const result = await this.read(more, abort.signal, expandSidebar)
      if (this.abort !== abort || abort.signal.aborted || this.disposed) return
      if (result.ok) {
        const previousRendered = this.state.rendered
        // Only a phase that means the list is *gone* may empty it. Signing out
        // does; a redrawing or collapsed sidebar does not — those rows still
        // describe conversations that exist, and the background watch below would
        // otherwise wipe the list every half minute while the reader keeps the
        // website folded.
        const items = result.value.phase === 'signed-out' ? []
          : result.value.phase === 'ready' ? mergeItems(this.state.items, result.value.items)
            : this.state.items
        // The page is still showing fewer rows than the list: the reader asked for
        // more and has not got past what they already had. Keep asking, but only
        // while the page is still delivering — a site that stops growing has
        // reached the end of what it will give.
        const behind = more && result.value.phase === 'ready' && result.value.items.length < items.length
        this.stagnantReads = more && result.value.items.length <= previousRendered ? this.stagnantReads + 1 : 0
        this.chainMore = behind && this.stagnantReads < 3 && this.catchUpLeft > 0
        if (this.chainMore) this.catchUpLeft--
        else this.catchUpLeft = 0
        this.patch({ phase: result.value.phase, items, rendered: result.value.items.length,
          refreshing: false, loadingMore: result.value.loadingMore })
        // Tell the settle window what this read *saw*, not what the list now holds.
        // Those differ: `items` is the accumulated mirror and keeps every row ever
        // read, so a reload whose first read returned nothing still leaves it full.
        // Judging "did the page answer" from it closes the retry window at once —
        // which is why pressing the button did nothing after a conversation was
        // deleted on the website.
        this.settleSawPhase = result.value.phase
        this.settleSawRows = result.value.items.length > 0
        return
      }
      // A failed read says nothing about the rows we already have. Emptying them
      // here is what made clicking a conversation look like the sidebar
      // refreshing: the click navigates the guest, the immediate re-read races the
      // document swap and fails with WEB_HISTORY_UNAVAILABLE, and the list was
      // wiped — then rebuilt from the top once a later read succeeded. Clicks on
      // the refresh button never raced, which is why they only ever appended.
      // Keeping the rows and reporting the failure is both honest and stable.
      if (this.state.items.length > 0) {
        // A transient "not readable yet" must not even raise the error note: the
        // next read is a second away and the rows are still correct.
        if (TRANSIENT_READ_CODES.has(result.error.code)) {
          this.patch({ ...this.state, refreshing: false, loadingMore: false })
          return
        }
        this.patch({ phase: 'error', items: this.state.items, rendered: this.state.rendered,
          refreshing: false, loadingMore: false, error: result.error })
        return
      }
      this.patch({ phase: 'error', items: [], rendered: 0, refreshing: false, loadingMore: false, error: result.error })
      // An error state is not a poll loop: the reader can ask again. But a transient
      // "not readable yet" on an empty list is the normal state right after entering
      // chat mode — the webview is still loading — so that one keeps watching.
      if (TRANSIENT_READ_CODES.has(result.error.code) && this.active) this.schedule(WEB_HISTORY_RETRY_MS)
    } catch {
      if (this.abort === abort && !abort.signal.aborted) {
        this.patch({ phase: 'unavailable', items: this.state.items, rendered: this.state.rendered,
          refreshing: false, loadingMore: false })
        if (this.active) this.schedule(WEB_HISTORY_RETRY_MS)
      }
    } finally {
      if (this.abort === abort) {
        this.abort = undefined
        // A resync the reader asked for while this read was in flight: it was
        // remembered rather than dropped, and this is the moment it can run. Zero
        // delay runs it on the next turn, after this function has fully returned —
        // a `return` here would be a control-flow statement inside `finally`, which
        // silently discards whatever the `try` was about to do.
        if (this.resyncPending && this.active) {
          this.resyncPending = false
          this.schedule(0, false)
        } else {
          const delay = this.settleDelay(more, this.chainMore)
          const chaining = this.chainMore
          this.chainMore = false
          if (this.active) this.schedule(delay, chaining)
        }
      }
    }
  }
  /**
   * How long to wait for the next read, including a refresh's own settle window.
   *
   * The reader's refresh arms `resyncArmed` because a reload reports `ready` on
   * document commit — before the site renders its list — so the first read after it
   * can legitimately return nothing. While that window is open a read that found no
   * rows is retried in a second, which is what makes the button look like it works;
   * everything else keeps its normal cadence.
   * @param more - whether the read that just finished was an explicit gesture.
   * @param chaining - whether a catch-up chain is still running.
   * @returns the delay in ms, or `undefined` for "do not read again on your own".
   */
  private settleDelay(more: boolean, chaining: boolean): number | undefined {
    if (chaining) return 1200
    if (this.resyncArmed > Date.now()) {
      // Judged on what the last read *saw*, never on the accumulated mirror. The
      // mirror holds every row ever read, so it stays full through a reload that
      // has not answered yet; using it here closed the window instantly and made
      // the button look dead.
      //
      // A folded sidebar is *not* an answer: the site restores that preference on
      // reload, so treating it as "there is nothing to show" ended the window before
      // the list was ever asked for.
      //
      // A `loading` list *is* an answer, though, and treating it as silence is what
      // turned one press into a dozen reads. The state says the box is open and the
      // site is filling it; asking again a second later cannot speed that up. So a
      // rendering list backs off instead of hammering: the first retry waits a beat
      // longer than the second-by-second cadence, and the ordinary idle watch takes
      // over from there.
      if (this.settleSawRows || this.settleSawPhase === 'signed-out') {
        this.resyncArmed = 0
      } else if (this.settleSawPhase === 'loading') {
        this.resyncArmed = 0
        return WEB_HISTORY_RETRY_MS * 3
      } else {
        return WEB_HISTORY_RETRY_MS
      }
    }
    return this.nextDelay(more)
  }
  /**
   * Read now, or as soon as the current read finishes — a reader's explicit gesture.
   *
   * `refresh` deliberately drops a request while one is in flight, which is right
   * for a gesture that would otherwise queue up. It is wrong for the
   * 刷新 / 重试 button: the reader pressed it and expects the list to follow, so a
   * press landing in the middle of a read has to be remembered instead of
   * swallowed.
   *
   * A press also arms a short settle watch. The reload told the guest to start
   * navigating, and the shell reports `ready` as soon as the *document* is committed
   * — before the site's own renderer has put the conversation list in the DOM. A
   * read landing in that gap answers `loading` with no rows, which is accepted as a
   * perfectly good read and then waits out the 30-second idle poll. So while this
   * flag is armed, a read that comes back with nothing yet is retried in a second
   * instead of half a minute, and the arming clears the first time the list really
   * answers.
   */
  resync(expandSidebar = true): void {
    if (this.disposed) return
    this.resyncArmed = Date.now() + WebHistoryMonitor.RESYNC_SETTLE_MS
    // The window is judged on this press's reads only; a verdict left over from an
    // earlier read would end it before the page has had a chance to answer.
    this.settleSawRows = false
    this.settleSawPhase = undefined
    // A resync has to *wake* the monitor, not just ask it politely.
    //
    // This is the one call that means "the reader asked, go and look", and the
    // monitor is very often asleep when it arrives: a pin navigates the guest to the
    // conversation first, and that navigation holds the monitor (`active = false`)
    // for as long as the page is reloading. `refresh(false, ...)` then returned
    // immediately on the `!active` guard — so the pin completed on the website, the
    // list was never re-read, and the sidebar kept showing the old state. Paused is
    // still honoured: that phase means the reader left chat mode.
    if (!this.active) {
      if (this.state.phase === 'paused') return
      this.active = true
    }
    // The flag means "a press landed while a read was in flight, so run it after".
    // Setting it unconditionally made a press fire **two** reads every time: this
    // method's own read is dispatched below, and when it finished it found the flag
    // still set and scheduled another one straight away. Two reads, two expansions of
    // the website's sidebar — which is the open-and-close-twice the reader kept
    // reporting, and it was never a timing problem.
    if (this.abort !== undefined) {
      this.resyncPending = true
      return
    }
    // Expand only when the caller asked for it. Pressing refresh does: the site
    // restores its folded-sidebar preference on reload, so without permission the list
    // could never come back. A read that merely picks up a change the plugin itself
    // just made does not — the list is already on screen, and opening the sidebar to
    // look at it makes the reader watch their page flip for nothing.
    void this.refresh(false, expandSidebar)
  }
  dispose(): void {
    this.pause('unavailable')
    this.disposed = true
    this.listeners.clear()
  }
}
