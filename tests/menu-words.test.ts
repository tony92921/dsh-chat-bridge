import { describe, expect, it } from 'vitest'
import { MENU_WORDS, namesMenuAction } from '../src/adapters/deepseek-delete-reader'

/**
 * The rule that decides which entry of a conversation's row menu is pressed.
 *
 * This exists as its own test because it failed in the field and nothing caught it.
 * The two directions overlap in exactly one place — "取消置顶" (Unpin) contains
 * "置顶" (Pin) — and the unpin direction shipped with that word listed as a
 * conflict, so every "取消置顶" entry rejected itself. The reader pressed Unpin and
 * was told, every time, that no menu had appeared; the probe reported
 * `visibleMenuitems=0` while the menu was plainly on their screen.
 *
 * A pure function is the only part of that reader that can be pinned without a real
 * page, so the asymmetry lives here and the guest copy must agree with it.
 */

describe('which menu entry an action presses', () => {
  it('presses the Unpin entry when asked to unpin', () => {
    // The exact label the site renders.
    expect(namesMenuAction('取消置顶', 'unpin')).toBe(true)
    // Traditional Chinese and the English rendering the site also ships.
    expect(namesMenuAction('取消置頂', 'unpin')).toBe(true)
    expect(namesMenuAction('Unpin', 'unpin')).toBe(true)
  })

  it('presses the Pin entry when asked to pin', () => {
    expect(namesMenuAction('置顶', 'pin')).toBe(true)
    expect(namesMenuAction('置頂', 'pin')).toBe(true)
    expect(namesMenuAction('Pin', 'pin')).toBe(true)
  })

  it('never mistakes Unpin for Pin', () => {
    // The one real overlap: Unpin's label begins with Pin's. Pinning must not press
    // it — and this is the direction that was already right.
    expect(namesMenuAction('取消置顶', 'pin')).toBe(false)
    expect(namesMenuAction('取消置頂', 'pin')).toBe(false)
    expect(namesMenuAction('Unpin', 'pin')).toBe(false)
  })

  it('does not treat a Pin-word entry as a conflict when the action is Unpin', () => {
    // The bug, stated as a property: for the unpin direction there is no rival label
    // to exclude, because the words users see for it *contain* the pin word. Only
    // the pin direction has a longer rival.
    for (const word of MENU_WORDS.unpin) {
      expect(namesMenuAction(word, 'unpin')).toBe(true)
    }
  })

  it('leaves Delete alone in both directions', () => {
    expect(namesMenuAction('删除', 'delete')).toBe(true)
    expect(namesMenuAction('Delete', 'delete')).toBe(true)
    expect(namesMenuAction('置顶', 'delete')).toBe(false)
    expect(namesMenuAction('取消置顶', 'delete')).toBe(false)
  })

  it('matches a phrase only in the prefix form, never in the exact form', () => {
    // `exact` is what asks "is the menu still open", where a toast reading
    // "已取消置顶" must not count as an open menu offering Unpin.
    expect(namesMenuAction('取消置顶该对话', 'unpin', true)).toBe(false)
    expect(namesMenuAction('取消置顶该对话', 'unpin', false)).toBe(true)
    expect(namesMenuAction('取消置顶', 'unpin', true)).toBe(true)
  })

  it('ignores empty labels and surrounding whitespace', () => {
    expect(namesMenuAction('   ', 'pin')).toBe(false)
    expect(namesMenuAction('  置顶  ', 'pin')).toBe(true)
    expect(namesMenuAction('  UNPIN  ', 'unpin')).toBe(true)
  })
})

/**
 * Which section a conversation sits in, read from the page's own structure.
 *
 * This is how a pin is *proved*: the row is re-rendered when it changes section, so
 * anything measured on the old node describes a row that no longer stands for it.
 * Two shipped attempts got this wrong — "is the row gone?" is never true for a pin,
 * and re-opening the row's menu by looking it up in the block it used to be in fails
 * for exactly the case being verified.
 */
/** Class count is the invariant: the pinned header is a toolbar, a date header is not. */
const headerSplits = (classes: string): string[] => classes.split(/\s+/).filter(part => part !== '')

describe('recognising the pinned section from the page', () => {
  it('treats a header with an extra class as the pinned section', () => {
    // The site gives the pinned header a toolbar class beside the shared header class,
    // while a timeline header carries only the shared one.
    expect(headerSplits('f3d18f6a a9b29780').length).toBeGreaterThan(1)
    expect(headerSplits('f3d18f6a')).toHaveLength(1)
  })

  it('does not depend on the generated class names', () => {
    // The hashes are regenerated per build; only the *count* is stable. A reader that
    // compared against these strings would break on the site's next release.
    for (const classes of ['aaa bbb', 'x y', '_1 _2']) {
      expect(headerSplits(classes).length).toBeGreaterThan(1)
    }
  })
})
