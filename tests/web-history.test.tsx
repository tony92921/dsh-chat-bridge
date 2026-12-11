import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webHistoryScript } from '../src/adapters/deepseek-history-reader'
import { WebHistoryMonitor, WEB_HISTORY_IDLE_MS } from '../src/adapters/web-history-monitor'
import { validateWebHistory, webConversationUrl, WEB_HISTORY_LIMITS, type WebHistoryItem, type WebHistoryPage } from '../src/shared/web-history'
import { ok, errCode, type Result } from '../src/shared/errors'
import { ChatBridgeController } from '../src/client/state/controller'
import { createPendingWorkImporter } from '../src/adapters/pending-work-importer'
import { MemoryArchiveRepository } from '../src/storage/memory-repository'
import { expectErr, expectOk } from './helpers'

const url = 'https://chat.deepseek.com/a/chat/s/synthetic-session'

/**
 * A harmless stand-in for `MouseEvent`/`KeyboardEvent`.
 *
 * The reader dispatches both at real elements — hovering a control to read its
 * tooltip, offering Escape to dismiss a stray panel. Inside a `vm` context the
 * constructors do not exist, and nothing in these fixtures listens for the events,
 * so a constructor-shaped function is the whole requirement.
 */
function fakeEvent(_type: string, _init?: unknown): void { void _type; void _init }
const page: WebHistoryPage = { scope: 'loaded-sidebar', phase: 'ready', pageUrl: 'https://chat.deepseek.com/a/chat',
  items: [{ url, title: 'Synthetic web title' }], loadingMore: false }
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function guest(options: { path?: string; known?: boolean; closed?: boolean; empty?: boolean; loading?: boolean;
  failed?: boolean; href?: string | null; title?: string; duplicate?: boolean } = {}) {
  const dispatched: string[] = []
  const row = { getAttribute: () => options.href === undefined ? '/a/chat/s/synthetic-session' : options.href,
    querySelectorAll: () => [{ textContent: options.title ?? 'Synthetic web title' }] }
  let offset = 0
  const root = {
    scrollHeight: 1800,
    clientHeight: 400,
    get scrollTop() { return offset },
    set scrollTop(value: number) { offset = value },
    getClientRects: () => [{}],
    dispatchEvent: (event: { type: string }) => { dispatched.push(event.type); return true },
    querySelectorAll: (selector: string) => selector === '*' ? []
      : options.empty ? [] : options.duplicate ? [row, row] : [row],
    querySelector: (selector: string) => options.failed && selector === '._47ef3ad, .fa9e7cfe'
      || options.loading && selector === '._06a97e9' || options.empty && selector === '.fd90d2b2' ? {} : null }
  const document = { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.' + (options.known === false ? 'other' : '6fca03582d') + '.js' }],
    querySelectorAll: (selector: string) => selector.includes('button') ? [] : options.closed ? [] : [root] }
  const run = (more = false): { ok: boolean; value?: unknown; code?: string } => vm.runInNewContext(webHistoryScript(more), {
    document, location: { origin: 'https://chat.deepseek.com', pathname: options.path ?? '/a/chat' }, URL, TextEncoder,
    Event, setTimeout, clearTimeout,
    // These APIs must never be touched by a DOM reader.
    get localStorage() { throw new Error('storage access forbidden') },
    get sessionStorage() { throw new Error('storage access forbidden') },
    fetch: () => { throw new Error('private network access forbidden') },
  })
  return { run, dispatched, offset: () => offset }
}

describe('website sidebar DOM reader', () => {
  it('reads actual link targets and title nodes without scrolling or network calls', () => {
    const { run, dispatched } = guest()
    expect(expectOk(validateWebHistory(run().value))).toEqual(page)
    expect(dispatched).toEqual([])
  })
  it('deduplicates pinned duplicates and scrolls only on an explicit load-more request', () => {
    const { run, dispatched, offset } = guest({ duplicate: true })
    expect(expectOk(validateWebHistory(run(true).value)).items).toHaveLength(1)
    // Ended up at the bottom, and said so: the website loads its next batch from the
    // scroll event, not from a value quietly sitting in a property.
    expect(offset()).toBe(1800)
    // Starts at the top, so the first round is a real move on its own; every later
    // round finds itself at the end and must step away first.
    expect(dispatched).toEqual(Array(WEB_HISTORY_LIMITS.reachRounds * 2 - 1).fill('scroll'))
  })
  /**
   * A tiny element fake, enough to model the shape the page renders: sections,
   * each holding a header sibling and the row links under it.
   */
  class FakeEl {
    children: FakeEl[] = []
    parentElement: FakeEl | null = null
    role: string | undefined
    constructor(readonly tagName: string, readonly className = '', readonly ownText = '',
      readonly attributes = new Map<string, string>()) {
      // `class` lives in the attribute map like any other, so the reader's own
      // getAttribute('class') sees exactly what a browser would expose.
      if (className !== '') attributes.set('class', className)
    }
    get textContent(): string {
      return this.ownText + this.children.map(child => child.textContent).join('')
    }
    getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
    hasAttribute(name: string): boolean { return this.attributes.has(name) }
    append(...nodes: FakeEl[]): void {
      for (const node of nodes) { node.parentElement = this; this.children.push(node) }
    }
    contains(other: FakeEl): boolean {
      return this.children.some(child => child === other || child.contains(other))
    }
    private static matchesOne(node: FakeEl, alternative: string): boolean {
      let rest = alternative.trim()
      const tag = /^[a-zA-Z][\w-]*/.exec(rest)?.[0]
      if (tag !== undefined) {
        if (node.tagName !== tag.toLowerCase()) return false
        rest = rest.slice(tag.length)
      }
      for (const match of rest.matchAll(/\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)) {
        if (match[1] !== undefined) {
          if (!node.className.split(/\s+/).includes(match[1])) return false
          continue
        }
        const value = node.getAttribute(match[2]!)
        if (value === null) return false
        if (match[3] !== undefined && value !== match[3]) return false
      }
      return true
    }
    private descendants(): FakeEl[] {
      return this.children.flatMap(child => [child, ...child.descendants()])
    }
    querySelectorAll(selector: string): FakeEl[] {
      const alternatives = selector.split(',')
      return this.descendants().filter(node => alternatives.some(alt => FakeEl.matchesOne(node, alt)))
    }
    querySelector(selector: string): FakeEl | null { return this.querySelectorAll(selector)[0] ?? null }
  }

  /** One row link carrying exactly one title node, as the site builds it. */
  const rowLink = (id: string, title: string): FakeEl => {
    const attributes = new Map([['href', `/a/chat/s/${id}`]])
    const row = new FakeEl('a', '_546d736', '', attributes)
    row.append(new FakeEl('span', 'c08e6e93', title))
    return row
  }

  /** A timeline section: the header the page printed, then its rows. */
  const section = (header: string, rows: FakeEl[]): FakeEl => {
    const box = new FakeEl('div', '_3098d02')
    box.append(new FakeEl('div', 'f3d18f6a', header), ...rows)
    return box
  }

  it('copies the timeline section the webpage itself printed above each row', () => {
    // The reader asked for the same grouping the webpage shows: 今天, 昨天, 7 天内,
    // 30 天内, then a month per older section. The rows carry no date, so the
    // printed header is the only honest source. Computed grouping here would be a
    // guess about a calendar the page owns.
    const root = new FakeEl('div', '_6d215eb')
    root.append(
      section('今天', [rowLink('today-1', 'Today one'), rowLink('today-2', 'Today two')]),
      section('昨天', [rowLink('yesterday', 'Yesterday one')]),
      section('2025-03', [rowLink('march', 'March one')]),
    )
    const result = vm.runInNewContext(webHistoryScript(false), {
      document: { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
        readyState: 'complete', querySelectorAll: () => [root] },
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    }) as { ok: boolean; value?: unknown }
    const grouped = expectOk(validateWebHistory(result.value))
    expect(grouped.items.map(item => [item.title, item.group])).toEqual([
      ['Today one', '今天'],
      ['Today two', '今天'],
      ['Yesterday one', '昨天'],
      ['March one', '2025-03'],
    ])
  })

  it('gives a row outside any section no group rather than a guessed one', () => {
    // A pinned conversation is not filed under a date on the page. Filing it under
    // one here would be inventing information the website never stated.
    const root = new FakeEl('div', '_6d215eb')
    root.append(rowLink('pinned', 'Pinned one'))
    const result = vm.runInNewContext(webHistoryScript(false), {
      document: { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
        readyState: 'complete', querySelectorAll: () => [root] },
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    }) as { ok: boolean; value?: unknown }
    const ungrouped = expectOk(validateWebHistory(result.value))
    expect(ungrouped.items).toHaveLength(1)
    expect(ungrouped.items[0]!.group).toBeUndefined()
  })

  it('marks a row in the pinned section as pinned, and files it under no date', () => {
    // The pinned section's header carries an extra class beside the shared header
    // class, because that header is a small toolbar rather than bare text. That is
    // the signal — and it has to be, because whether the header is *pressable*
    // depends on how many conversations are pinned (it only becomes a fold control
    // past ten), so a control test would classify a normally-sized pinned section
    // as an ordinary date group. That is exactly what shipped and what the reader
    // then reported.
    const root = new FakeEl('div', '_6d215eb')
    const pinnedSection = new FakeEl('div', '_3098d02')
    const pinnedHeader = new FakeEl('div', 'f3d18f6a a9b29780')
    pinnedHeader.append(new FakeEl('span', '', '置顶'))
    pinnedSection.append(pinnedHeader, rowLink('pinned-1', 'Pinned one'))
    root.append(
      pinnedSection,
      section('今天', [rowLink('today-1', 'Today one')]),
    )
    const result = vm.runInNewContext(webHistoryScript(false), {
      document: { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
        readyState: 'complete', querySelectorAll: () => [root] },
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    }) as { ok: boolean; value?: unknown }
    const read = expectOk(validateWebHistory(result.value))
    const pinned = read.items.find(entry => entry.title === 'Pinned one')!
    expect(pinned.pinned).toBe(true)
    // It keeps the section's own printed label. Dropping it left pinned rows floating
    // above the timeline with no heading at all — the reader reported the missing
    // 「置顶」 text directly.
    expect(pinned.group).toBe('置顶')
    const today = read.items.find(entry => entry.title === 'Today one')!
    expect(today.group).toBe('今天')
    expect(today.pinned).toBeUndefined()
  })

  it('still recognises a pinned section whose header became a fold control', () => {
    // Past ten pins the same header grows a pressable fold button. The section must
    // keep being recognised, so the check looks at the header's shape (an extra
    // class) rather than at whether it is interactive.
    const root = new FakeEl('div', '_6d215eb')
    const pinnedSection = new FakeEl('div', '_3098d02')
    const pinnedHeader = new FakeEl('div', 'f3d18f6a a9b29780')
    const fold = new FakeEl('div', 'f8ca4798', '', new Map([['role', 'button'], ['tabindex', '0']]))
    fold.append(new FakeEl('span', '', '置顶'))
    pinnedHeader.append(fold)
    pinnedSection.append(pinnedHeader, rowLink('pinned-2', 'Pinned two'))
    root.append(pinnedSection, section('昨天', [rowLink('yesterday-1', 'Yesterday one')]))
    const result = vm.runInNewContext(webHistoryScript(false), {
      document: { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
        readyState: 'complete', querySelectorAll: () => [root] },
      location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    }) as { ok: boolean; value?: unknown }
    const read = expectOk(validateWebHistory(result.value))
    expect(read.items.find(entry => entry.title === 'Pinned two')!.pinned).toBe(true)
    expect(read.items.find(entry => entry.title === 'Yesterday one')!.group).toBe('昨天')
  })

  it('reports a still-parsing document as not ready, not as an unsupported version', () => {
    // The reader saw 网页版本或历史结构暂不支持 on the panel right after a refresh, on a
    // page that then worked normally. The reload's `ready` fires when the document
    // commits, which is before its bundle script has been parsed — and a missing
    // script tag was read as "a version this reader cannot handle". One of those is
    // transient, the other is a verdict, and they must not share an answer.
    const parsing = { scripts: [],
      readyState: 'loading',
      querySelectorAll: () => [] }
    const run = (_more: boolean) => vm.runInNewContext(webHistoryScript(false), {
      document: parsing, location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    })
    expect(run(false)).toMatchObject({ ok: false, code: 'WEB_HISTORY_UNAVAILABLE' })
    // A finished document that still lacks the bundle really is unsupported.
    const settled = { scripts: [], readyState: 'complete', querySelectorAll: () => [] }
    const after = vm.runInNewContext(webHistoryScript(false), {
      document: settled, location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    })
    expect(after).toMatchObject({ ok: false, code: 'WEB_HISTORY_UNSUPPORTED' })
  })
  it('calls a half-drawn row "not ready", never "unsupported"', () => {
    // The reader's first refresh attempt showed 网页版本或历史结构暂不支持 on a page
    // that then worked. The site mounts a row's anchor before its title, so a read
    // landing in that gap saw a link with no title in it — and the row check could
    // only describe that as an unsupported structure. Half-rendered is not
    // unsupported: one is a moment, the other is a verdict.
    const row = { getAttribute: () => '/a/chat/s/synthetic', querySelectorAll: () => [] }
    const root = { querySelectorAll: () => [row], querySelector: () => null }
    const document = { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
      querySelectorAll: () => [root] }
    const result = vm.runInNewContext(webHistoryScript(false), {
      document, location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    })
    expect(result).toMatchObject({ ok: false, code: 'WEB_HISTORY_UNAVAILABLE' })
  })
  it('gates new frontend builds and multi-select or unsafe routes', () => {
    for (const options of [{ known: false }, { href: null }, { href: 'https://example.com/a/chat/s/x' },
      { href: '/a/chat/s/x?token=synthetic' }, { href: '/a/chat/s/x#fragment' }, { title: '' }]) {
      expect(guest(options).run()).toMatchObject({ ok: false, code: 'WEB_HISTORY_UNSUPPORTED' })
    }
  })
  it('distinguishes sign-in, hidden sidebar, loading, empty and server error', () => {
    for (const [options, phase] of [[{ path: '/sign_in' }, 'signed-out'], [{ closed: true }, 'sidebar-closed'],
      [{ loading: true }, 'loading'], [{ empty: true }, 'ready']] as const) {
      const read = expectOk(validateWebHistory(guest(options).run().value))
      expect(read.phase).toBe(phase); expect(read.items).toEqual([])
    }
    expect(guest({ failed: true }).run()).toMatchObject({ ok: false, code: 'WEB_HISTORY_LOAD_FAILED' })
  })
  it('reads a sidebar that is collapsed: the titles are in the DOM either way', () => {
    // A hidden list still has text, which is why the reader could mirror ~100
    // conversations while the website's sidebar was shut. Loading is the part that
    // needs layout, and that distinction is the whole point of this case.
    const { run, dispatched } = guest()
    expect(expectOk(validateWebHistory(run().value)).items).toHaveLength(1)
    expect(dispatched).toEqual([])
  })
})

describe('load-more scrolling on a list that stays at the bottom', () => {
  it('steps away from the bottom so the next request is a real scroll', () => {
    // The website fetches its next batch on a scroll *transition* towards the end.
    // After the first request the list sits at the bottom already, so assigning the
    // same offset again is not a scroll and nothing is fetched — which is exactly
    // why the first bottom-reach worked and every later one did nothing.
    let offset = 1800
    const offsets: number[] = []
    const events: string[] = []
    const row = { getAttribute: () => '/a/chat/s/synthetic',
      querySelectorAll: () => [{ textContent: 'Synthetic title' }] }
    const list = {
      scrollHeight: 1800,
      clientHeight: 400,
      get scrollTop() { return offset },
      set scrollTop(value: number) { offset = value; offsets.push(value) },
      dispatchEvent: (event: { type: string }) => { events.push(event.type); return true },
      querySelectorAll: (selector: string) => selector === '*' ? [] : [row],
      querySelector: () => null,
      getClientRects: () => [{}],
    }
    const document = { scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
      querySelectorAll: () => [list] }
    vm.runInNewContext(webHistoryScript(true), {
      document, location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
      Event, setTimeout, clearTimeout,
    })
    // Stepped up first, then back to the bottom, and both moves announced — repeated,
    // because the site's batch lands later and pushes the end further down.
    // Already at the bottom from the previous request, so every round must step away
    // first: 1400, 1800, repeatedly.
    expect(offsets).toEqual(Array.from({ length: WEB_HISTORY_LIMITS.reachRounds }, () => [1400, 1800]).flat())
    expect(events).toEqual(Array(WEB_HISTORY_LIMITS.reachRounds * 2).fill('scroll'))
  })
})
describe('temporary expansion, driven by geometry and a measured consequence', () => {
  /**
   * A page whose list is mounted inside a zero-width box, plus the chrome buttons
   * the reader may press.
   *
   * This mirrors what the real page reports: seven pressable controls, no ARIA
   * hooks at all, three of them 34x34 in the top-left corner. A press only counts
   * if the collapsed box widens, which is the consequence the reader measures.
   */
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- keeps the fake beside its cases.
  function fakePage(options: { corner?: 'one' | 'after-decoy' | 'inert' | 'none' | 'inside-box'; named?: boolean } = {}) {
    let open = false
    const scrollTo = vi.fn()
    let nextRow = 0
    /** Distinct URLs, because the reader deduplicates by URL. */
    const makeRow = () => ({ getAttribute: () => '/a/chat/s/synthetic-session-' + (nextRow++),
      querySelectorAll: () => [{ textContent: 'Synthetic web title' }] })
    const box: Record<string, unknown> = {
      get offsetWidth() { return open ? 260 : 0 },
      getClientRects: () => open ? [{}] : [],
      contains: (element: { insideBox?: boolean }) => element.insideBox === true,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 260, bottom: 600, width: open ? 260 : 0, height: 600 }),
      querySelectorAll: () => [],
      // The real page's ancestry ends at `body`; the reader walks up to find the
      // sidebar band, so a stub that ends in `undefined` is not a smaller page, it
      // is a different one.
      parentElement: null,
    }
    let offset = 0
    // Each batch the site delivers adds one row; rows are what "load more" measures.
    let rows = 1
    const listRoot = {
      parentElement: box,
      getClientRects: () => open ? [{}] : [],
      scrollHeight: 1800,
      clientHeight: 400,
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 260, bottom: 600, width: open ? 260 : 0, height: 600 }),
      get scrollTop() { return offset },
      set scrollTop(value: number) { offset = value; scrollTo(value) },
      dispatchEvent: () => true,
      querySelectorAll: (selector: string) => selector === '*' || selector !== 'a._546d736'
        ? [] : Array.from({ length: rows }, () => makeRow()),
      querySelector: () => null,
    }
    const corner = (left: number, opens: boolean, insideBox = false) => ({
      clicks: 0,
      isConnected: true,
      insideBox,
      children: [],
      // The real toggle publishes its name as the tooltip 收起边栏 while open. A
      // named fixture lets the fold find it; an unnamed one must never be pressed.
      getAttribute: (name: string) => (options.named === true && name === 'aria-label'
        ? (open ? '收起边栏' : '打开边栏')
        : null),
      hasAttribute: () => false,
      contains: () => false,
      querySelectorAll: () => [],
      querySelector: () => null,
      closest: () => null,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ left, top: 15, right: left + 34, bottom: 49, width: 34, height: 34 }),
      dispatchEvent: () => true,
      click() {
        this.clicks++
        if (insideBox) { open = !open; return }
        if (opens) open = !open
      },
    })
    const replacement = corner(63, true)
    /**
     * Same corner, different slot: pressing it would open the page's search dialog.
     *
     * It never names itself as the sidebar toggle — that is the whole reason the
     * fold must not sweep this corner. A fixture that let it carry the toggle's
     * label would be testing the wrong thing.
     */
    const search = {
      ...corner(27, false),
      opensSearch: false,
      getAttribute: (name: string) => (name === 'aria-label' ? '搜索对话内容' : null),
    }
    const controls = options.corner === 'none' ? []
      : options.corner === 'inside-box' ? [corner(63, true, true)]
        : options.corner === 'inert' ? [corner(63, false)]
          : options.corner === 'after-decoy' ? [corner(63, false), corner(99, true)]
            : [corner(63, true)]
    const escapeSink = { parentElement: null, dispatchEvent: () => true }
    const document = {
      scripts: [{ src: 'https://fe-static.deepseek.com/chat/static/main.6fca03582d.js' }],
      // The real ancestry terminates at `body`, and the reader's walk stops there.
      body: escapeSink,
      documentElement: escapeSink,
      activeElement: null,
      elementFromPoint: () => null,
      dispatchEvent: () => true,
      querySelectorAll: (selector: string) => {
        if (selector === '._6d215eb') return [listRoot]
        // A re-render replaces the corner control with a fresh node: same place,
        // new element. The first one reports itself disconnected once opened.
        return open ? [search, replacement] : controls
      },
      getElementById: () => null,
    }
    // The sandbox needs the globals the real page has: the reader asks controls to
    // name themselves through their own attributes and hover tooltips, and it
    // dismisses a stray panel by offering Escape to every level that listens. None
    // of those exist in a bare `vm` context, and a missing one surfaces as e.g.
    // "window is not defined" rather than as the behaviour being wrong.
    const windowStub = { innerWidth: 1280, innerHeight: 900, dispatchEvent: () => true }
    const run = async (more: boolean, expand: boolean, hints?: unknown): Promise<{ ok: boolean; value?: unknown; code?: string }> =>
      vm.runInNewContext(webHistoryScript(more, expand, hints as never), {
        document, location: { origin: 'https://chat.deepseek.com', pathname: '/a/chat' }, URL, TextEncoder,
        Event, setTimeout, clearTimeout,
        window: windowStub,
        getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
        // The reader dispatches mouse and keyboard events at real elements; these
        // stand in for the constructors without pretending to deliver anything.
        MouseEvent: fakeEvent,
        KeyboardEvent: fakeEvent,
        get localStorage() { throw new Error('storage access forbidden') },
        get sessionStorage() { throw new Error('storage access forbidden') },
        fetch: () => { throw new Error('private network access forbidden') },
      })
    const detach = { on: false }
    return {
      run, controls, scrollTo, search, isOpen: () => open, grow: () => { rows++ },
      /** Model the page re-rendering its chrome: the opener node goes away. */
      detachOpenerOnOpen() {
        detach.on = true
        const original = controls[0]!
        Object.defineProperty(original, 'isConnected', { get: () => !open })
      },
    }
  }

  it('folds the sidebar back when the control names itself', async () => {
    // The reader's request: the refresh opens the website's sidebar to read it, then
    // should close it again. It folds by *name* — the tooltip this page shows on
    // hover reads 收起边栏 while open — so nothing else in that corner can be hit.
    const h = fakePage({ named: true })
    const result = await h.run(true, true)
    expect(expectOk(validateWebHistory(result.value)).items).toHaveLength(1)
    // The list is hidden again: opened once to read, then folded by an identified
    // control. Which *node* did the folding is not the point — this page re-renders
    // its chrome on open, so the closer is a fresh element in the same place.
    expect(h.isOpen()).toBe(false)
    // The search neighbour was never touched, in either direction.
    expect(h.search.clicks).toBe(0)
  })

  it('goes straight to the remembered toggle on the next read', async () => {
    // The reader asked for this: once a run identifies the toggle, the next one
    // should not walk the candidates again. Same rule as the delete reader — the
    // remembered point narrows which control is *asked*, and it still has to name
    // itself; the viewport travels with it because this page is responsive.
    const first = fakePage({ named: true })
    const opened = await first.run(true, true)
    const envelope = opened as Record<string, unknown>
    const hints = envelope.hints as { folded?: { x: number; y: number; width: number; height: number } } | undefined
    expect(hints?.folded).toBeDefined()
    // A second read is handed that hint, and it must still fold the list back.
    const second = fakePage({ named: true })
    const again = await second.run(true, true, hints as never)
    expect(expectOk(validateWebHistory(again.value)).items).toHaveLength(1)
    expect(second.isOpen()).toBe(false)
    expect(second.search.clicks).toBe(0)
  })

  it('presses the corner control once, reads the revealed list, then folds only by name', async () => {
    // The read now folds the sidebar back afterwards, because the reader asked for
    // it: pressing refresh opened the website's sidebar, so it should close again.
    //
    // In this fixture the controls carry no name at all — no attribute and no
    // tooltip — so the fold correctly does **not** press anything and the list stays
    // open. That is the rule this whole release rests on: an unnamed control is
    // never pressed. The named case is covered by the test below.
    const h = fakePage()
    const result = await h.run(true, true)
    expect(expectOk(validateWebHistory(result.value)).items).toHaveLength(1)
    expect(h.controls[0]?.clicks).toBe(1)
    // Nothing unnamed was pressed to close it, so it is still open — and that is the
    // safe outcome, not a missing feature.
    expect(h.isOpen()).toBe(true)
    // The search button shares the corner one slot over: pressing it would open the
    // page's search dialog, which is what a corner sweep did on the real page.
    expect(h.search.clicks).toBe(0)
    // One reach per round, plus a step-away whenever the round starts at the end: the
    // site's batch lands later and moves the end further down, so one scroll would
    // only keep up with nothing.
    expect(h.scrollTo).toHaveBeenCalledTimes(WEB_HISTORY_LIMITS.reachRounds * 2 - 1)
  })

  it('keeps reaching while the site keeps delivering, instead of one batch per click', async () => {
    // Measured on the real page: the batch lands ~2.5s after the scroll and pushes the
    // end ~4000px further down. Reading straight after the scroll therefore returned
    // the old list, and the reader had to click again merely to catch up.
    vi.useFakeTimers()
    try {
      const h = fakePage()
      const pending = h.run(true, true)
      // Each settle window that passes delivers one more batch.
      for (let round = 0; round < 2; round++) {
        h.grow()
        // oxlint-disable-next-line eslint/no-await-in-loop -- one settle window at a time: the point.
        await vi.advanceTimersByTimeAsync(WEB_HISTORY_LIMITS.settleDelay)
      }
      await vi.advanceTimersByTimeAsync(WEB_HISTORY_LIMITS.settleDelay * WEB_HISTORY_LIMITS.settleAttempts)
      const result = await pending
      // All three batches are in the answer, from a single request.
      expect(expectOk(validateWebHistory(result.value)).items).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })
  it('moves on when the first control changes nothing, and undoes that press', async () => {
    const h = fakePage({ corner: 'after-decoy' })
    const result = await h.run(true, true)
    expect(expectOk(validateWebHistory(result.value)).items).toHaveLength(1)
    // The decoy was pressed and released; the real toggle opened once.
    expect(h.controls[0]?.clicks).toBe(2)
    expect(h.controls[1]?.clicks).toBe(1)
    expect(h.search.clicks).toBe(0)
    expect(h.isOpen()).toBe(true)
  })

  it('still reads when opening replaced the control, and never sweeps the corner', async () => {
    const h = fakePage({ corner: 'one' })
    h.detachOpenerOnOpen()
    const result = await h.run(true, true)
    expect(expectOk(validateWebHistory(result.value)).items).toHaveLength(1)
    // Nothing else in that corner is pressed, whatever happened to the opener.
    expect(h.search.clicks).toBe(0)
  })
  it('never presses a control that sits inside the collapsed box', async () => {
    const h = fakePage({ corner: 'inside-box' })
    await h.run(true, true)
    expect(h.controls[0]?.clicks).toBe(0)
  })

  it('leaves the page alone when nothing is pressable, or when the click never asked', async () => {
    const none = fakePage({ corner: 'none' })
    await none.run(true, true)
    expect(none.isOpen()).toBe(false)
    const passive = fakePage()
    await passive.run(true, false)
    expect(passive.controls[0]?.clicks).toBe(0)
  })
})
describe('explicit permission travels with the request', () => {
  it('asks a poll for no page contact and a click for a temporary expand', async () => {
    // The permission must not be invented anywhere along the chain: the 3 s poll
    // asks for `false`, and only the reader's click can ask for `true`.
    vi.useFakeTimers()
    const read = vi.fn(async (_more: boolean, _signal: AbortSignal, _expand: boolean) => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(read.mock.calls[0]?.[2]).toBe(false)
    await history.refresh(true, true)
    expect(read.mock.calls[1]?.[0]).toBe(true)
    expect(read.mock.calls[1]?.[2]).toBe(true)
    history.dispose()
  })
})
describe('untrusted history boundary', () => {
  it('accepts supported routes while rejecting credentials, queries and fabricated links', () => {
    expect(webConversationUrl(url)).toBe(url)
    for (const bad of ['https://user@chat.deepseek.com/a/chat/s/x', 'https://chat.deepseek.com/share/x',
      url + '?x=1', url + '#x', 'javascript:alert(1)', 'https://chat.deepseek.com/a/chat/s/%2fsecret']) {
      expect(webConversationUrl(bad)).toBeUndefined()
    }
  })
  it('rejects unknown data, duplicate URLs, remote-count claims and oversize titles', () => {
    for (const value of [{ ...page, total: 999 }, { ...page, items: [...page.items, ...page.items] },
      { ...page, phase: 'signed-out' }, { ...page, items: [{ url, title: 'x'.repeat(WEB_HISTORY_LIMITS.title + 1) }] },
      { ...page, items: [{ url, title: 'ok', token: 'synthetic' }] }, { ...page, pageUrl: page.pageUrl + '?secret=synthetic' }]) {
      expectErr(validateWebHistory(value), 'WEB_HISTORY_UNSUPPORTED')
    }
    expectErr(validateWebHistory({ ...page, items: Array.from({ length: 5001 }, () => page.items[0]) }), 'WEB_HISTORY_TOO_LARGE')
  })
  it('does not echo untrusted field names or titles in errors', () => {
    const result = validateWebHistory({ ...page, 'private title synthetic': true })
    expect(result.ok).toBe(false); expect(JSON.stringify(result)).not.toContain('private title')
  })
})

describe('history monitor lifetime', () => {
  it('watches a loaded list slowly rather than never, and replaces it on sign-out', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual(page.items)
    // Not a poll: while the reader is only looking, nothing re-reads.
    await vi.advanceTimersByTimeAsync(WEB_HISTORY_IDLE_MS - 1000)
    expect(read).toHaveBeenCalledTimes(1)
    // But deleting a conversation on the website is not a navigation, so the only
    // way this list learns about it is by asking again — slowly, passively, and
    // only for as long as the reader is in chat mode.
    await vi.advanceTimersByTimeAsync(1000)
    expect(read).toHaveBeenCalledTimes(2)
    const renamed = { ...page, items: [{ url, title: 'Renamed' }] }
    read.mockResolvedValue(ok(renamed))
    // An explicit gesture still reads at once and picks the change up.
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items[0]?.title).toBe('Renamed')
    // Signing out empties the list, which restarts the one-second watch.
    read.mockResolvedValue(ok({ ...page, phase: 'signed-out', pageUrl: 'https://chat.deepseek.com/sign_in', items: [] }))
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual([])
    const beforeIdle = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(read.mock.calls.length).toBeGreaterThan(beforeIdle)
    history.dispose(); await vi.advanceTimersByTimeAsync(9000)
    const settled = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(9000)
    expect(read.mock.calls.length).toBe(settled)
  })
  it('applies a pin locally and moves the row to the front without reading the page', async () => {
    // The reader compared this to deleting, which updates the list and touches nothing
    // else. Pinning was re-reading the page, and a read may open and fold the
    // website's sidebar — so a pin flipped their page twice for a change the plugin
    // had just performed itself. Now it applies that one fact, like a delete does.
    vi.useFakeTimers()
    const first = { url: 'https://chat.deepseek.com/a/chat/s/one', title: 'One' }
    const second = { url: 'https://chat.deepseek.com/a/chat/s/two', title: 'Two' }
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: [first, second] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    const readsAfterLoad = read.mock.calls.length

    history.setPinned(second.url, true, '置顶')
    // No page read was triggered by the pin itself.
    await vi.advanceTimersByTimeAsync(0)
    expect(read.mock.calls.length).toBe(readsAfterLoad)
    const items = history.getSnapshot().items
    expect(items.map(item => item.title)).toEqual(['Two', 'One'])
    // The heading the page prints is carried across, which is what files the row in
    // 置顶 rather than leaving it as the first row of whatever section it came from.
    expect(items[0]?.pinned).toBe(true)
    expect(items[0]?.group).toBe('置顶')

    // Unpin takes the page's new heading, so the row is filed where it now belongs.
    history.setPinned(second.url, false, '今天')
    const after = history.getSnapshot().items
    expect(after.find(item => item.title === 'Two')?.pinned).toBeUndefined()
    expect(after.find(item => item.title === 'Two')?.group).toBe('今天')
    history.dispose()
  })

  it('pins without inventing a heading when the page reported none', async () => {
    // The heading comes from the page or not at all: guessing 置顶 here would be
    // inventing what the site prints, and the next read would have to correct it.
    vi.useFakeTimers()
    const only = { url: 'https://chat.deepseek.com/a/chat/s/one', title: 'One' }
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: [{ ...only, group: '今天' }] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.setPinned(only.url, true)
    const pinned = history.getSnapshot().items[0]!
    expect(pinned.pinned).toBe(true)
    // Its old heading is left alone rather than replaced with a guess.
    expect(pinned.group).toBe('今天')
    history.dispose()
  })

  it('moves a row to the front once the page reports it pinned', async () => {
    // The merge preserves the order already on screen, which is right for a list the
    // reader is watching — but a conversation pinned while they watched would keep
    // its old slot among the ordinary rows. In practice that is indistinguishable
    // from the pin not having happened, and it was reported as exactly that.
    vi.useFakeTimers()
    const first = { url: 'https://chat.deepseek.com/a/chat/s/one', title: 'One' }
    const second = { url: 'https://chat.deepseek.com/a/chat/s/two', title: 'Two' }
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: [first, second] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items.map(item => item.title)).toEqual(['One', 'Two'])

    // The page now pins the second one: it should lead, and say why.
    read.mockResolvedValue(ok({ ...page, items: [{ ...first }, { ...second, pinned: true, group: '置顶' }] }))
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    const items = history.getSnapshot().items
    expect(items.map(item => item.title)).toEqual(['Two', 'One'])
    expect(items[0]?.pinned).toBe(true)
    history.dispose()
  })

  it('wakes a held monitor when a resync arrives', async () => {
    // The reader pinned a conversation on the website and the sidebar did not
    // update. Pinning navigates the guest to that conversation first, and that
    // navigation holds the monitor for as long as the page is reloading. `resync`
    // then delegated to `refresh`, whose `!active` guard returned immediately — so
    // the website had changed and the list was never re-read.
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    // The page starts reloading: the monitor is held, not paused.
    history.hold('loading')
    const held = read.mock.calls.length
    // A resync is the reader asking, so it must wake it.
    history.resync(); await vi.advanceTimersByTimeAsync(50)
    expect(read.mock.calls.length).toBe(held + 1)
    history.dispose()
  })

  it('leaves a paused monitor asleep even for a resync', async () => {
    // Paused means the reader left chat mode; reading their account from a panel
    // nobody is looking at is exactly what pause exists to prevent.
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.pause('paused')
    const paused = read.mock.calls.length
    history.resync(); await vi.advanceTimersByTimeAsync(500)
    expect(read.mock.calls.length).toBe(paused)
    history.dispose()
  })

  it('watches an empty list every second and stops as soon as a row arrives', async () => {
    // The owner's rule: retry quickly while there is nothing to show, then stop.
    // Three seconds was a fixed timer that kept reading a list of hundreds of rows.
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: [] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    const afterFirst = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(afterFirst + 1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(afterFirst + 2)
    // The website finishes loading its list: rows appear, the watch stops.
    read.mockResolvedValue(ok(page))
    await vi.advanceTimersByTimeAsync(1000)
    const withRows = read.mock.calls.length
    expect(history.getSnapshot().items).toEqual(page.items)
    await vi.advanceTimersByTimeAsync(20000)
    expect(read.mock.calls.length).toBe(withRows)
    history.dispose()
  })
  it('reads once per refresh press, not twice', async () => {
    // The reader kept reporting that the website's sidebar opened and closed twice
    // for one press. It was never a timing problem: `resync` set "a press is
    // pending" and then dispatched its own read, and that read found the flag still
    // set when it finished and scheduled another one. Two reads, two expansions.
    //
    // Nothing pinned this before, which is why it survived several releases of
    // looking at the *timing* of the reads instead of their number.
    vi.useFakeTimers()
    const read = vi.fn(async (_more: boolean, _signal: AbortSignal, _expand: boolean): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    const settled = read.mock.calls.length
    history.resync(); await vi.advanceTimersByTimeAsync(50)
    // Exactly one read for the press, and it carries the expand permission.
    expect(read.mock.calls.length).toBe(settled + 1)
    expect(read.mock.calls.at(-1)?.[2]).toBe(true)
    // And no follow-up read is queued just because the press happened.
    await vi.advanceTimersByTimeAsync(50)
    expect(read.mock.calls.length).toBe(settled + 1)
    history.dispose()
  })
  it('still remembers a press that lands while a read is in flight', async () => {
    // `refresh` drops a request while one is running, which is right for a gesture
    // that would otherwise queue up. It is wrong for the 刷新 / 重试 button: the
    // reader pressed it and expects the list to follow, and a press swallowed by a
    // read already in progress is indistinguishable from a broken button.
    vi.useFakeTimers()
    let release: (() => void) | undefined
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => {
      if (release !== undefined) {
        const pending = release
        release = undefined
        await new Promise<void>(resolve => { pending(); resolve() })
      }
      return ok(page)
    })
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    const settled = read.mock.calls.length
    // Start a read that will not finish yet.
    let unblock: (() => void) | undefined
    release = () => { unblock?.() }
    read.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { unblock = resolve })
      return ok(page)
    })
    void history.refresh()
    // The reader presses refresh while that read is still running.
    history.resync()
    expect(read.mock.calls.length).toBe(settled + 1)
    unblock?.()
    await vi.advanceTimersByTimeAsync(10)
    // The remembered resync ran as soon as the running read finished.
    expect(read.mock.calls.length).toBe(settled + 2)
    history.dispose()
  })
  it('stops re-expanding the sidebar while the list is merely still rendering', async () => {
    // Straight from the reader's own probe on the live page:
    //   reads=#15:expand #16 #17:expand #18:expand #19 #20 #21:expand ...
    //   | reads=plain>loading presses=0 saw=loading
    // One press produced a dozen reads, most of them carrying the expand permission,
    // and every reading saw `loading`. Expanding a list that is already open and
    // rendering is not what unblocks it — it toggles the control shut and back — so
    // each retry was a visible flick. The permission now follows the state that needs
    // it: only a folded list justifies another press.
    vi.useFakeTimers()
    const read = vi.fn(async (_more: boolean, _signal: AbortSignal, _expand: boolean): Promise<Result<WebHistoryPage>> =>
      ok({ ...page, phase: 'loading', items: [] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.resync(); await vi.advanceTimersByTimeAsync(0)
    // The press itself may expand — that is the reader's own request, and the first
    // attempt is the only one allowed to open the box.
    const atPress = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(1500)
    // Everything after it must not: the list answered `loading`, which says the box is
    // open. Pressing again would toggle it shut and back, once per retry.
    for (const call of read.mock.calls.slice(atPress)) expect(call[2]).toBe(false)
    // And a rendering list backs off instead of being re-read every second: the
    // dozen reads from one press must not come back.
    expect(read.mock.calls.length).toBeLessThan(atPress + 2)
    history.dispose()
    vi.useRealTimers()
  })
  it('keeps the expand permission while the list stays folded', async () => {
    // The other half, which must not regress: a folded list never fixes itself, so
    // every retry inside the window has to keep asking for the expansion. Narrowing
    // the permission above must not re-open the old deadlock where the list stayed
    // folded and the button looked dead.
    vi.useFakeTimers()
    const read = vi.fn(async (_more: boolean, _signal: AbortSignal, _expand: boolean): Promise<Result<WebHistoryPage>> =>
      ok({ ...page, phase: 'sidebar-closed', items: [] }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.resync(); await vi.advanceTimersByTimeAsync(0)
    const atPress = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(1200)
    expect(read.mock.calls.length).toBeGreaterThan(atPress)
    // Still folded: the retries keep the permission.
    for (const call of read.mock.calls.slice(atPress)) expect(call[2]).toBe(true)
    history.dispose()
    vi.useRealTimers()
  })
  it('keeps looking for the list for a moment after a reader presses refresh', async () => {
    // The reload's `ready` fires when the *document* commits, which is measurably
    // before the site renders its conversation list. So the first read after a
    // press legitimately comes back with nothing, and treating that as "the list is
    // empty" is what made the button look broken: thirty seconds passed before the
    // next attempt. A press therefore opens a short settle window in which an empty
    // answer is retried in a second.
    vi.useFakeTimers()
    let rows: WebHistoryItem[] = []
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: rows }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.resync(); await vi.advanceTimersByTimeAsync(0)
    const armed = read.mock.calls.length
    // Still nothing rendered: retried a second later rather than half a minute on.
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(armed + 1)
    // The site's own fetch lands, and the arming clears on the answer.
    rows = [{ url, title: 'Named by the site' }]
    await vi.advanceTimersByTimeAsync(1000)
    expect(history.getSnapshot().items).toHaveLength(1)
    // Back to the ordinary idle cadence: no immediate further read.
    const settled = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(read.mock.calls.length).toBe(settled)
    history.dispose()
  })
  it('keeps retrying after a reload whose reads have not answered yet', async () => {
    // The reader's actual case: delete a conversation on the website, press refresh,
    // and the list does not move. Two things were wrong, both from judging the
    // settle window on the *accumulated* mirror instead of on what each read saw.
    //
    // 1. The mirror still held every old row, so "we have rows" was true from the
    //    first moment and the retry window closed before the page answered.
    // 2. The website restores its folded-sidebar preference on reload, so the read
    //    returned `sidebar-closed` — which was treated as "nothing to show" and
    //    ended the window too.
    vi.useFakeTimers()
    let rows: WebHistoryItem[] = []
    let phase: WebHistoryPage['phase'] = 'sidebar-closed'
    const read = vi.fn(async (_more: boolean, _signal: AbortSignal, _expand: boolean): Promise<Result<WebHistoryPage>> => ok({ ...page, phase, items: rows }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    // A populated mirror, as the reader has after any normal session.
    rows = [{ url, title: 'Before the reload' }]
    phase = 'ready'
    await vi.advanceTimersByTimeAsync(1000)
    expect(history.getSnapshot().items).toHaveLength(1)
    // Now the reload: the page comes back folded and renders nothing yet.
    rows = []
    phase = 'sidebar-closed'
    history.resync(); await vi.advanceTimersByTimeAsync(0)
    const afterPress = read.mock.calls.length
    // It must keep asking rather than settling for `sidebar-closed` or for the old
    // rows still sitting in the mirror.
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(afterPress + 1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(afterPress + 2)
    // The reload's own permission expands the folded sidebar, and the list arrives.
    expect(read.mock.calls.at(-1)?.[2]).toBe(true)
    rows = [{ url, title: 'After the reload' }]
    phase = 'ready'
    await vi.advanceTimersByTimeAsync(1000)
    expect(history.getSnapshot().items[0]?.title).toBe('After the reload')
    // Answered: back to the ordinary cadence, no further immediate reads.
    const settled = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(read.mock.calls.length).toBe(settled)
    history.dispose()
  })
  it('keeps watching while the webview is held in a transient phase', async () => {
    // The deadlock this pins: entering chat mode holds the monitor as "loading" while
    // the webview starts. A hold used to cancel the timer and clear `active`, and no
    // later patch was guaranteed to arrive — so the list stayed empty forever, and
    // even the explicit button was dropped by the `!active` guard.
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok({ ...page, items: [] }))
    const history = new WebHistoryMonitor(read)
    history.hold('loading')
    const before = read.mock.calls.length
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(read.mock.calls.length).toBeGreaterThan(before + 1)
    history.dispose()
  })
  it('lets an explicit request wake a held monitor and read at once', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.hold('loading')
    const before = read.mock.calls.length
    await history.refresh(true, true)
    expect(read.mock.calls.length).toBe(before + 1)
    expect(history.getSnapshot().items).toEqual(page.items)
    history.dispose()
  })
  it('does not read from a paused monitor, which means the reader left chat', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.pause('paused')
    const before = read.mock.calls.length
    await history.refresh(true, true)
    await vi.advanceTimersByTimeAsync(30000)
    expect(read.mock.calls.length).toBe(before)
    history.dispose()
  })
  it('ignores old in-flight reads after pause and never overlaps reads', async () => {
    vi.useFakeTimers()
    let finish!: (value: Result<WebHistoryPage>) => void
    const read = vi.fn(() => new Promise<Result<WebHistoryPage>>(resolve => { finish = resolve }))
    const history = new WebHistoryMonitor(read)
    history.resume(); await history.refresh(true)
    expect(read).toHaveBeenCalledTimes(1)
    history.pause('loading')
    finish(ok(page)); await vi.advanceTimersByTimeAsync(10000)
    expect(history.getSnapshot().items).toEqual([]); expect(read).toHaveBeenCalledTimes(1)
    history.dispose()
  })
  it('keeps the loaded rows through a transient reload instead of blinking empty', async () => {
    // Every guest navigation passes through `loading`. Clearing the rows there made
    // the sidebar flash empty and refill on each click, which was reported as
    // "the sidebar refreshes on every click".
    vi.useFakeTimers()
    const history = new WebHistoryMonitor(async () => ok(page))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual(page.items)
    history.hold('loading')
    expect(history.getSnapshot().phase).toBe('loading')
    expect(history.getSnapshot().items).toEqual(page.items)
    // `unavailable` is the same story: the guest reports it between documents, and
    // the rows still describe the account.
    history.hold('unavailable')
    expect(history.getSnapshot().phase).toBe('unavailable')
    expect(history.getSnapshot().items).toEqual(page.items)
    // A terminal stop still drops them: the rows describe a page that is gone.
    history.pause('unavailable')
    expect(history.getSnapshot().items).toEqual([])
    history.dispose()
  })
  it('keeps links while work is active, keeps the rows on a read failure and cancels pending timers', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<Result<WebHistoryPage>> => ok(page))
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    history.pause('paused', false)
    expect(history.getSnapshot().items).toEqual(page.items)
    await vi.advanceTimersByTimeAsync(9000); expect(read).toHaveBeenCalledOnce()
    // A failed read says nothing about the rows already on screen. Wiping them is
    // what made a conversation click look like a refresh: the click navigates the
    // guest and the immediate re-read races the document swap.
    read.mockResolvedValue(errCode('WEB_HISTORY_UNSUPPORTED', 'unsupported page'))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual(page.items)
    expect(history.getSnapshot().phase).toBe('error')
    expect(history.getSnapshot().error?.code).toBe('WEB_HISTORY_UNSUPPORTED')
    history.dispose()
  })
  it('does not shorten the list when the website re-renders only its first batch', async () => {
    // The reported bug: the list grew to 1000+ rows through load-more, and clicking
    // any one of them snapped it back to 100. The click re-mounts the website's
    // sidebar, which re-mounts it with its first batch only, and replacing the rows
    // with that window threw away every batch the reader had loaded.
    vi.useFakeTimers()
    const many = Array.from({ length: 1000 }, (_, index) => ({ url: url + '-' + index, title: 'Row ' + index }))
    let rendered = many
    const history = new WebHistoryMonitor(async () => ok({ ...page, items: rendered }))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toHaveLength(1000)
    // The click navigates; the site comes back with its first hundred rows, retitled.
    rendered = many.slice(0, 100).map(item => ({ url: item.url, title: item.title + ' (retitled)' }))
    // The click holds the monitor while the guest swaps documents; the hold's own
    // timer is what reads again once the page is back.
    history.hold('loading')
    await vi.advanceTimersByTimeAsync(1000)
    expect(history.getSnapshot().items).toHaveLength(1000)
    expect(history.getSnapshot().items[0]?.title).toBe('Row 0 (retitled)')
    expect(history.getSnapshot().items[999]?.title).toBe('Row 999')
    // A conversation started since the last read belongs ahead of the kept rows:
    // the site lists newest first.
    rendered = [{ url: url + '-new', title: 'Brand new' }, ...many.slice(0, 100)]
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items[0]?.title).toBe('Brand new')
    expect(history.getSnapshot().items).toHaveLength(1001)
    history.dispose()
  })
  it('walks the page up to the rows already shown when the reader asks for more', async () => {
    // Keeping the rows across a click would otherwise leave the button looking
    // broken: the site has its first batch, the mirror has ten, and one read only
    // asks for one batch. One gesture has to cover the distance.
    vi.useFakeTimers()
    const many = Array.from({ length: 1100 }, (_, index) => ({ url: url + '-' + index, title: 'Row ' + index }))
    let pageRows = 1100
    const read = vi.fn(async (more: boolean): Promise<Result<WebHistoryPage>> => {
      if (more) pageRows = Math.min(1100, pageRows + 100)
      return ok({ ...page, items: many.slice(0, pageRows) })
    })
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toHaveLength(1100)
    // The click re-mounts the site's sidebar with its first batch only.
    pageRows = 100
    history.hold('loading')
    await vi.advanceTimersByTimeAsync(1000)
    expect(history.getSnapshot().items).toHaveLength(1100)
    expect(history.getSnapshot().rendered).toBe(100)
    // One press, and the page is walked up until it passes what the mirror shows.
    await history.refresh(true, true)
    for (let round = 0; round < 12; round++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one chained read per round, by design.
      await vi.advanceTimersByTimeAsync(1200)
    }
    expect(history.getSnapshot().rendered).toBe(1100)
    expect(history.getSnapshot().items).toHaveLength(1100)
    expect(history.getSnapshot().phase).toBe('ready')
    history.dispose()
  })
  it('gives up the catch-up when the site stops delivering instead of scrolling forever', async () => {
    vi.useFakeTimers()
    const many = Array.from({ length: 1000 }, (_, index) => ({ url: url + '-' + index, title: 'Row ' + index }))
    let pageRows = 1000
    const read = vi.fn(async (more: boolean): Promise<Result<WebHistoryPage>> => {
      // The site refuses to load more: every "more" comes back with the same rows.
      if (more) pageRows = 100
      return ok({ ...page, items: many.slice(0, pageRows) })
    })
    const history = new WebHistoryMonitor(read)
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    const settled = read.mock.calls.length
    await history.refresh(true, true)
    await vi.advanceTimersByTimeAsync(60000)
    // Bounded: the chain stops after a few quiet rounds, leaving the rows alone.
    expect(read.mock.calls.length).toBeLessThan(settled + 8)
    expect(history.getSnapshot().items).toHaveLength(1000)
    history.dispose()
  })
  it('drops a conversation the website no longer has, and keeps the rest', async () => {
    // Clicking a deleted row is the only evidence the mirror will ever get: rows
    // otherwise survive every narrower read, so without this the deleted one would
    // sit in the list forever.
    vi.useFakeTimers()
    const history = new WebHistoryMonitor(async () => ok(page))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual(page.items)
    // Only the URL that was named goes; anything else is left alone.
    history.forget(url + '-not-here')
    expect(history.getSnapshot().items).toEqual(page.items)
    history.forget(url)
    expect(history.getSnapshot().items).toEqual([])
    // Forgetting twice is not an event.
    const listener = vi.fn()
    history.subscribe(listener)
    history.forget(url)
    expect(listener).not.toHaveBeenCalled()
    history.dispose()
  })
  it('drops a row deleted in the middle, and only that one', async () => {
    // The two cases a narrower read can mean are told apart by position: a row that
    // is absent while rows after it are still rendered is gone; a row that is absent
    // with nothing rendered after it was simply below the window.
    vi.useFakeTimers()
    const many = Array.from({ length: 300 }, (_, index) => ({ url: url + '-' + index, title: 'Row ' + index }))
    let rendered = many
    const history = new WebHistoryMonitor(async () => ok({ ...page, items: rendered }))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toHaveLength(300)
    // Deleted on the website: the row is gone, its neighbours are still rendered.
    rendered = many.filter((_, index) => index !== 5)
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toHaveLength(299)
    expect(history.getSnapshot().items.some(item => item.url === url + '-5')).toBe(false)
    // Truncated: the page came back with its first hundred rows, so nothing below
    // that window is evidence of anything. (Its own list no longer has row 5.)
    rendered = many.filter((_, index) => index !== 5).slice(0, 100)
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toHaveLength(299)
    history.dispose()
  })
  it('keeps the rows when the site redraws or folds its list, and only empties it on real sign-out', async () => {
    vi.useFakeTimers()
    let rendered: WebHistoryPage = page
    const history = new WebHistoryMonitor(async () => ok(rendered))
    history.resume(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual(page.items)
    // `loading` with no rows means the site is redrawing the list, not that the
    // reader's conversations stopped existing.
    rendered = { ...page, phase: 'loading', items: [] }
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().phase).toBe('loading')
    expect(history.getSnapshot().items).toEqual(page.items)
    // Folding the website's sidebar makes the list unreadable, not absent. This
    // matters now that a loaded list re-reads on a slow watch: folding it must not
    // wipe the rows on the next tick.
    rendered = { ...page, phase: 'sidebar-closed', items: [] }
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().phase).toBe('sidebar-closed')
    expect(history.getSnapshot().items).toEqual(page.items)
    // Signing out is the one phase that means the list is gone.
    rendered = { ...page, phase: 'signed-out', pageUrl: 'https://chat.deepseek.com/sign_in', items: [] }
    await history.refresh(); await vi.advanceTimersByTimeAsync(0)
    expect(history.getSnapshot().items).toEqual([])
    history.dispose()
  })
})

describe('sidebar rendering and navigation', () => {
  it('queues a web target and opens Chat without importing or sending', () => {
    const open = vi.fn(() => ok(undefined))
    const openChatPanel = vi.fn(() => ok(undefined))
    const repository = new MemoryArchiveRepository()
    const controller = new ChatBridgeController({ openRepository: async () => ok(repository),
      navigation: { openChatPanel, returnToWork: () => ok(undefined), dispose: () => {} },
      webCarrier: { capability: { state: 'available', noteKey: 'test' }, open, dispose: () => {} },
      createWorkImporter: repo => createPendingWorkImporter(repo), download: () => {}, now: () => new Date(), newRequestId: () => 'id' })
    controller.openWebConversation(url)
    expect(open).toHaveBeenCalledExactlyOnceWith({ url }); expect(openChatPanel).toHaveBeenCalledOnce()
    controller.openWebConversation('https://example.com')
    expect(open).toHaveBeenCalledOnce()
    controller.openImport(); controller.openWebConversation(url)
    expect(open).toHaveBeenCalledOnce()
    controller.dispose()
  })
})
