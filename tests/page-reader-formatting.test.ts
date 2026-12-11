import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * Direct tests for the reader's structural Markdown conversion.
 *
 * The reader ships as one stringified function that only runs inside the guest,
 * and its block-level structures are what regressed:
 *
 *  - every `<li>` was emitted as an unordered `- ` item regardless of its
 *    parent, with no indentation for nested lists;
 *  - a `<table>` was flattened to `cell\t` runs inside a bare `\n`, losing the
 *    header/body split and all column structure.
 *
 * Driving `read()` directly isolates that formatting from the page gate and
 * virtual-list scroll fixtures, which are orthogonal to it.
 */
class El {
  tagName: string
  childNodes: unknown[] = []
  className = ''
  nodeType = 1
  attributes = new Map<string, string>()
  parent: El | null = null
  value = ''
  constructor(tagName: string) { this.tagName = tagName }
  get classList(): { contains(name: string): boolean } {
    return { contains: (name: string) => this.className.split(' ').includes(name) }
  }
  get children(): El[] { return this.childNodes.filter((node): node is El => node instanceof El) }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value) }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null }
  hasAttribute(name: string): boolean { return this.attributes.has(name) }
  appendChild(node: El): El { node.parent = this; this.childNodes.push(node); return node }
  /** Depth-first search, matching how the reader walks a table's rows. */
  querySelectorAll(selector: string): El[] {
    const matches: El[] = []
    const visit = (node: El): void => {
      if (selector === 'tr' ? node.tagName === 'TR' : node.tagName === selector.toUpperCase()) matches.push(node)
      for (const child of node.children) visit(child)
    }
    for (const child of this.children) visit(child)
    return matches
  }
  querySelector(selector: string): El | null {
    if (selector === 'pre') return this.children.find(child => child.tagName === 'PRE') ?? null
    return this.querySelectorAll(selector)[0] ?? null
  }
  closest(selector: string): El | null {
    const wanted = selector.toUpperCase()
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let node: El | null = this
    while (node !== null) { if (node.tagName === wanted) return node; node = node.parent }
    return null
  }
}

/** A text node, which the reader distinguishes by `nodeType`. */
function text(value: string): unknown { return { nodeType: 3, textContent: value } }

/** Build `LI` elements under one list container. */
function list(tag: string, items: string[]): El {
  const container = new El(tag)
  for (const item of items) {
    const li = new El('LI')
    li.childNodes = [text(item)]
    container.appendChild(li)
  }
  return container
}

/**
 * Evaluate the reader's real `read()` converter in isolation.
 *
 * The TypeScript source is evaluated after stripping annotations, mirroring
 * what the bundler hands the guest.
 */
function readNode(): (node: unknown, depth: number) => string {
  const source = readFileSync('src/adapters/deepseek-page-reader.ts', 'utf8')
  const start = source.indexOf('  const fence = (text: string')
  const end = source.indexOf('  /** Parse one rendered row')
  if (start === -1 || end === -1) throw new Error('reader source shape changed; update this extractor')
  const snippet = stripTypes(source.slice(start, end))
  const factory = new Function('HTMLElement', 'Node',
    'let unsupported = false\n' + snippet + '\nreturn read') as (h: unknown, n: unknown) => (node: unknown, depth: number) => string
  return factory(El, { TEXT_NODE: 3 })
}

/**
 * Strip TypeScript annotations so the reader body can run under `new Function`.
 *
 * Uses the project's own TypeScript compiler rather than hand-rolled regexes:
 * the reader contains type predicates (`(child): child is HTMLElement =>`) and
 * nested array types that a regex mis-handles, and a subtly wrong strip would
 * silently test different code than the bundler ships.
 */
function stripTypes(code: string): string {
  const js = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText
  // `transpileModule` keeps the surrounding scope's type-only imports out of
  // the picture but leaves comments; they are harmless here.
  return js
}

describe('reader list conversion', () => {
  const read = readNode()

  it('keeps an unordered list as bullets on their own lines', () => {
    expect(read(list('UL', ['alpha', 'beta']), 0)).toBe('\n\n- alpha\n- beta\n\n')
  })

  /**
   * The reported defect: an ordered list came out as bullets.
   *
   * The site renders numbered procedures as `<ol>`, and flattening them to `- `
   * silently destroyed the ordering, so a captured "step 1/2/3" read back as an
   * unordered set.
   */
  it('numbers an ordered list instead of bulleting it', () => {
    expect(read(list('OL', ['first', 'second', 'third']), 0)).toBe('\n\n1. first\n2. second\n3. third\n\n')
  })

  it('indents a nested list under its parent item', () => {
    const outer = new El('UL')
    const parent = new El('LI')
    parent.childNodes = [text('outer'), list('UL', ['inner'])]
    outer.appendChild(parent)
    expect(read(outer, 0)).toBe('\n\n- outer\n  - inner\n\n')
  })

  it('honors an explicit ordered start and per-item value', () => {
    const ol = list('OL', ['c', 'd'])
    ol.setAttribute('start', '3')
    expect(read(ol, 0)).toBe('\n\n3. c\n4. d\n\n')
  })

  it('keeps a nested ordered list numbered inside an unordered parent', () => {
    const ul = new El('UL')
    const parent = new El('LI')
    parent.childNodes = [text('top'), list('OL', ['one', 'two'])]
    ul.appendChild(parent)
    expect(read(ul, 0)).toBe('\n\n- top\n  1. one\n  2. two\n\n')
  })

  it('does not split a list item across blank lines', () => {
    // A tight list must stay tight: a blank line BETWEEN items turns it into
    // loose paragraphs when the Markdown is re-rendered. The leading `\n\n` is
    // the list's own block separator and is expected.
    const rendered = read(list('UL', ['a', 'b', 'c']), 0)
    expect(rendered).toBe('\n\n- a\n- b\n- c\n\n')
    expect(rendered.slice(2)).not.toMatch(/\n\n-/)
  })
})

/** Build a `<table>` from a header row and body rows. */
function table(header: string[], rows: string[][], options: { headerInThead?: boolean; align?: (string | undefined)[] } = {}): El {
  const el = new El('TABLE')
  const makeCell = (tag: string, value: string, align?: string): El => {
    const cell = new El(tag)
    cell.childNodes = [text(value)]
    if (align !== undefined) cell.setAttribute('align', align)
    return cell
  }
  const headerRow = new El('TR')
  header.forEach((value, index) => headerRow.appendChild(makeCell('TH', value, options.align?.[index])))
  if (options.headerInThead === false) {
    const tbody = new El('TBODY')
    tbody.appendChild(headerRow)
    for (const row of rows) {
      const tr = new El('TR')
      for (const value of row) tr.appendChild(makeCell('TD', value))
      tbody.appendChild(tr)
    }
    el.appendChild(tbody)
    return el
  }
  const thead = new El('THEAD')
  thead.appendChild(headerRow)
  el.appendChild(thead)
  const tbody = new El('TBODY')
  for (const row of rows) {
    const tr = new El('TR')
    for (const value of row) tr.appendChild(makeCell('TD', value))
    tbody.appendChild(tr)
  }
  el.appendChild(tbody)
  return el
}

describe('reader table conversion', () => {
  const read = readNode()

  /**
   * The reported defect: tables were flattened instead of rendered.
   *
   * Cells used to be emitted as `text\t` inside a bare `\n` wrapper, so a
   * captured table lost its header/body split and its columns entirely and read
   * back as one run-on line.
   */
  it('renders a header and body as a Markdown pipe table', () => {
    expect(read(table(['Name', 'Qty'], [['apple', '3'], ['pear', '12']]), 0))
      .toBe('\n\n| Name | Qty |\n| --- | --- |\n| apple | 3 |\n| pear | 12 |\n\n')
  })

  it('renders a header row that is not wrapped in thead', () => {
    expect(read(table(['H1', 'H2'], [['a', 'b']], { headerInThead: false }), 0))
      .toBe('\n\n| H1 | H2 |\n| --- | --- |\n| a | b |\n\n')
  })

  it('keeps ragged rows aligned instead of shifting columns', () => {
    expect(read(table(['A', 'B', 'C'], [['1'], ['1', '2', '3']]), 0))
      .toBe('\n\n| A | B | C |\n| --- | --- | --- |\n| 1 |   |   |\n| 1 | 2 | 3 |\n\n')
  })

  it('widens a colspan so later cells stay in their own column', () => {
    const el = new El('TABLE')
    const thead = new El('THEAD')
    const headerRow = new El('TR')
    for (const value of ['A', 'B', 'C']) { const th = new El('TH'); th.childNodes = [text(value)]; headerRow.appendChild(th) }
    thead.appendChild(headerRow); el.appendChild(thead)
    const tbody = new El('TBODY')
    const wide = new El('TR')
    const spanned = new El('TD'); spanned.childNodes = [text('merged')]; spanned.setAttribute('colspan', '2'); wide.appendChild(spanned)
    const last = new El('TD'); last.childNodes = [text('tail')]; wide.appendChild(last)
    tbody.appendChild(wide); el.appendChild(tbody)
    expect(read(el, 0)).toBe('\n\n| A | B | C |\n| --- | --- | --- |\n| merged |   | tail |\n\n')
  })

  it('carries declared column alignment into the separator row', () => {
    expect(read(table(['L', 'C', 'R'], [['1', '2', '3']], { align: ['left', 'center', 'right'] }), 0))
      .toBe('\n\n| L | C | R |\n| :--- | :---: | ---: |\n| 1 | 2 | 3 |\n\n')
  })

  it('reads style-based alignment too', () => {
    const el = table(['A'], [['1']])
    const header = el.querySelectorAll('tr')[0]!.children[0]!
    header.attributes.delete('align')
    header.setAttribute('style', 'text-align: center;')
    expect(read(el, 0)).toContain('| :---: |')
  })

  it('escapes a pipe in a cell so it cannot invent a column', () => {
    expect(read(table(['Expr'], [['a | b']]), 0)).toBe('\n\n| Expr |\n| --- |\n| a \\| b |\n\n')
  })

  it('flattens cell content onto one line', () => {
    const el = table(['Multiline'], [['line one']])
    const cell = el.querySelectorAll('tr')[1]!.children[0]!
    cell.childNodes = [text('line'), new El('BR'), text('two')]
    expect(read(el, 0)).toBe('\n\n| Multiline |\n| --- |\n| line two |\n\n')
  })

  it('does not mistake a body-only table for one with a header', () => {
    // No `<th>` and no `<thead>`: every row is data. Promoting row 0 to the
    // header would duplicate it, so an empty header is synthesized and all rows
    // are kept — losing or doubling a data row is worse than a blank header.
    const el = new El('TABLE')
    const tbody = new El('TBODY')
    for (const row of [['a', 'b'], ['c', 'd']]) {
      const tr = new El('TR')
      for (const value of row) { const td = new El('TD'); td.childNodes = [text(value)]; tr.appendChild(td) }
      tbody.appendChild(tr)
    }
    el.appendChild(tbody)
    expect(read(el, 0)).toBe('\n\n|   |   |\n| --- | --- |\n| a | b |\n| c | d |\n\n')
  })
})
