import { describe, expect, it, vi } from 'vitest'

import {
  focusAdjacentTabStopSoon,
  focusOpenTypeaheadMenuOption,
  getProjectTogglePrefixLabelStyle,
} from './projectSelectorUtils'

describe('getProjectTogglePrefixLabelStyle', () => {
  it('returns inherit color when disabled', () => {
    const style = getProjectTogglePrefixLabelStyle(true)
    expect(style.color).toBe('inherit')
  })

  it('returns regular text color when enabled', () => {
    const style = getProjectTogglePrefixLabelStyle(false)
    expect(style.color).toContain('--pf-t--global--text--color--regular')
  })

  it('returns regular text color when isDisabled is undefined (enabled by default)', () => {
    const style = getProjectTogglePrefixLabelStyle(undefined)
    expect(style.color).toContain('--pf-t--global--text--color--regular')
  })

  it('includes consistent padding regardless of disabled state', () => {
    const disabledStyle = getProjectTogglePrefixLabelStyle(true)
    const enabledStyle = getProjectTogglePrefixLabelStyle(false)

    expect(disabledStyle.paddingInlineStart).toBe('var(--pf-t--global--spacer--control--horizontal--default)')
    expect(enabledStyle.paddingInlineStart).toBe('var(--pf-t--global--spacer--control--horizontal--default)')

    expect(disabledStyle.paddingInlineEnd).toBe('var(--pf-t--global--spacer--xs)')
    expect(enabledStyle.paddingInlineEnd).toBe('var(--pf-t--global--spacer--xs)')
  })
})

describe('focusOpenTypeaheadMenuOption', () => {
  it('focuses the first option button on ArrowDown', () => {
    const menu = document.createElement('div')
    menu.setAttribute('role', 'listbox')
    const first = document.createElement('button')
    const second = document.createElement('button')
    const firstItem = document.createElement('li')
    const secondItem = document.createElement('li')
    firstItem.append(first)
    secondItem.append(second)
    menu.append(firstItem, secondItem)
    document.body.append(menu)
    const focusSpy = vi.spyOn(first, 'focus')

    focusOpenTypeaheadMenuOption('ArrowDown')

    expect(focusSpy).toHaveBeenCalled()
    menu.remove()
  })

  it('focuses the last option button on ArrowUp', () => {
    const menu = document.createElement('div')
    menu.setAttribute('role', 'listbox')
    const first = document.createElement('button')
    const last = document.createElement('button')
    const firstItem = document.createElement('li')
    const lastItem = document.createElement('li')
    firstItem.append(first)
    lastItem.append(last)
    menu.append(firstItem, lastItem)
    document.body.append(menu)
    const focusSpy = vi.spyOn(last, 'focus')

    focusOpenTypeaheadMenuOption('ArrowUp')

    expect(focusSpy).toHaveBeenCalled()
    menu.remove()
  })
})

describe('focusAdjacentTabStopSoon', () => {
  it('advances focus to the next tab stop after dismiss', () => {
    vi.useFakeTimers()
    const first = document.createElement('input')
    const second = document.createElement('button')
    second.textContent = 'After'
    document.body.append(first, second)
    first.focus()

    focusAdjacentTabStopSoon(first, 'forward')
    vi.advanceTimersByTime(300)

    expect(second).toHaveFocus()
    first.remove()
    second.remove()
    vi.useRealTimers()
  })
})
