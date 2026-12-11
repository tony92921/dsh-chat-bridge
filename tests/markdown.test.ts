/**
 * The colouring contract is losslessness: a token that is coloured wrongly is a
 * cosmetic bug, but a token that is *dropped* silently corrupts archived code.
 * These tests therefore assert reconstruction, not appearance.
 */

import { describe, expect, it } from 'vitest'
import { isValidElement, type ReactNode } from 'react'
import { highlight } from '../src/client/highlight'
import { renderMarkdown } from '../src/client/markdown'

/** Flatten React nodes back to the text a reader would see. */
function flatten(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flatten).join('')
  if (isValidElement(node)) return flatten((node.props as { children?: ReactNode }).children)
  return ''
}

/** Collect every className in the tree, to prove colouring actually happened. */
function classes(node: ReactNode, found: string[] = []): string[] {
  if (Array.isArray(node)) { node.forEach(item => { classes(item, found) }); return found }
  if (!isValidElement(node)) return found
  const props = node.props as { className?: string; children?: ReactNode }
  if (props.className !== undefined) found.push(props.className)
  classes(props.children, found)
  return found
}

/** Assert no rendered element is an image: markup must never become an element. */
function visit(node: ReactNode): void {
  if (Array.isArray(node)) { node.forEach(visit); return }
  if (!isValidElement(node)) return
  expect(node.type).not.toBe('img')
  visit((node.props as { children?: ReactNode }).children)
}

describe('highlight', () => {
  const samples: Array<[string, string]> = [
    ['typescript', 'const answer: number = 42 // the answer\nfunction f() { return "hi" }\n'],
    ['javascript', "let s = 'a\\'b'\nclass A extends B {}\n"],
    ['python', 'def go(x):\n    # comment\n    return None\n'],
    ['go', 'func main() {\n\tfmt.Println(`raw`)\n}\n'],
    ['rust', 'fn main() { let mut x = 0u8; }\n'],
    ['json', '{"a": 1, "b": [true, null], "c": "x"}\n'],
    ['css', '/* note */\n.a > .b { color: #ff0000; margin: 8px; }\n'],
    ['scss', '@media (min-width: 40em) { .x { top: 0; } }\n'],
    ['bash', '#!/bin/sh\nexport A="${B}"\necho \'hi\'  # done\n'],
    ['yaml', 'name: x\nlist:\n  - one\n'],
    ['text', 'plain  text\n  indented\n'],
    ['unknown-lang', 'whatever 💡 “quotes” 中文\n'],
  ]

  it('never changes a single character of the source', () => {
    for (const [language, code] of samples) {
      expect(flatten(highlight(code, language)), `language=${language}`).toBe(code)
    }
  })

  it('survives pathological input without dropping text', () => {
    const cases = ['', '```', '"unterminated', '/* open comment', '`backtick', 'a'.repeat(2000), '\n\n\n', '\\\\\\""\'\'']
    for (const code of cases) {
      expect(flatten(highlight(code, 'typescript'))).toBe(code)
    }
  })

  it('colours real tokens for a known language', () => {
    const painted = classes(highlight('const x = 1 // hi\n', 'typescript'))
    expect(painted).toContain('dshcb-hl-keyword')
    expect(painted).toContain('dshcb-hl-number')
    expect(painted).toContain('dshcb-hl-comment')
  })

  it('leaves plain-text fences uncoloured', () => {
    expect(classes(highlight('just words\n', 'text'))).toEqual([])
  })
})

describe('renderMarkdown', () => {
  it('renders a fenced block and keeps its language label', () => {
    const tree = renderMarkdown('before\n\n```ts\nconst a = 1\n```\n\nafter')
    const text = flatten(tree)
    expect(text).toContain('const a = 1')
    expect(text).toContain('before')
    expect(text).toContain('after')
    // The fence markers themselves are structural, not content.
    expect(text).not.toContain('```')
    expect(classes(tree)).toContain('dshcb-md-block')
    expect(classes(tree)).toContain('dshcb-md-pre')
  })

  it('treats an unclosed fence as running to the end', () => {
    const text = flatten(renderMarkdown('intro\n```py\nprint(1)\nprint(2)'))
    expect(text).toContain('print(2)')
    expect(classes(renderMarkdown('x\n```py\nprint(1)'))).toContain('dshcb-md-block')
  })

  it('keeps a longer fence from being closed early by a shorter one', () => {
    const text = flatten(renderMarkdown('````md\n```js\ninner()\n```\n````'))
    expect(text).toContain('inner()')
  })

  it('renders prose, headings and inline code without HTML injection', () => {
    const tree = renderMarkdown('# Title\n\nuse `a < b` and **bold**\n\n- one\n- two')
    const text = flatten(tree)
    expect(text).toContain('Title')
    expect(text).toContain('a < b')
    expect(text).toContain('bold')
    expect(classes(tree)).toContain('dshcb-md-code')
    expect(classes(tree)).toContain('dshcb-md-li')
  })

  it('leaves HTML in a message literal instead of executing it', () => {
    const html = '<img src=x onerror=alert(1)>'
    const tree = renderMarkdown(html)
    visit(tree)
    expect(flatten(tree)).toContain(html)
  })
})
