import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { focusAdjacentTabStopSoon } from './projectSelectorUtils'
import { cancelProjectTypeaheadFocusLoop } from './projectTypeaheadFocus'
import { useProjectTypeaheadTabDismiss } from './useProjectTypeaheadTabDismiss'

vi.mock('./projectSelectorUtils', () => ({
  focusAdjacentTabStopSoon: vi.fn(),
}))

vi.mock('./projectTypeaheadFocus', () => ({
  cancelProjectTypeaheadFocusLoop: vi.fn(),
}))

describe('useProjectTypeaheadTabDismiss', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    document.body.replaceChildren()
  })

  it('closes the menu on Tab and moves focus to the next tab stop', () => {
    const typeaheadInputRef = { current: document.createElement('input') }
    const selectorRootRef = { current: document.createElement('div') }
    selectorRootRef.current.append(typeaheadInputRef.current)
    document.body.append(selectorRootRef.current)

    const suppressFilterUpdateOnCloseRef = { current: false }
    const closedByTabRef = { current: false }
    const tabDirectionRef = { current: 'forward' as const }
    const clearTypeaheadOnly = vi.fn()
    const setIsOpen = vi.fn()

    renderHook(() =>
      useProjectTypeaheadTabDismiss({
        isOpen: true,
        typeaheadInputRef,
        selectorRootRef,
        suppressFilterUpdateOnCloseRef,
        closedByTabRef,
        tabDirectionRef,
        clearTypeaheadOnly,
        setIsOpen,
      })
    )

    typeaheadInputRef.current.focus()
    typeaheadInputRef.current.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    )

    expect(cancelProjectTypeaheadFocusLoop).toHaveBeenCalled()
    expect(suppressFilterUpdateOnCloseRef.current).toBe(true)
    expect(closedByTabRef.current).toBe(true)
    expect(tabDirectionRef.current).toBe('forward')
    expect(clearTypeaheadOnly).toHaveBeenCalled()
    expect(setIsOpen).toHaveBeenCalledWith(false)
    expect(focusAdjacentTabStopSoon).toHaveBeenCalledWith(typeaheadInputRef.current, 'forward')
  })

  it('records Shift+Tab as backward dismiss', () => {
    const typeaheadInputRef = { current: document.createElement('input') }
    const selectorRootRef = { current: document.createElement('div') }
    selectorRootRef.current.append(typeaheadInputRef.current)
    document.body.append(selectorRootRef.current)

    const suppressFilterUpdateOnCloseRef = { current: false }
    const closedByTabRef = { current: false }
    const tabDirectionRef = { current: 'forward' as const }
    const clearTypeaheadOnly = vi.fn()
    const setIsOpen = vi.fn()

    renderHook(() =>
      useProjectTypeaheadTabDismiss({
        isOpen: true,
        typeaheadInputRef,
        selectorRootRef,
        suppressFilterUpdateOnCloseRef,
        closedByTabRef,
        tabDirectionRef,
        clearTypeaheadOnly,
        setIsOpen,
      })
    )

    typeaheadInputRef.current.focus()
    typeaheadInputRef.current.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    )

    expect(tabDirectionRef.current).toBe('backward')
    expect(focusAdjacentTabStopSoon).toHaveBeenCalledWith(typeaheadInputRef.current, 'backward')
  })

  it('ignores Tab when the menu is closed', () => {
    const typeaheadInputRef = { current: document.createElement('input') }
    const selectorRootRef = { current: document.createElement('div') }
    document.body.append(selectorRootRef.current)

    renderHook(() =>
      useProjectTypeaheadTabDismiss({
        isOpen: false,
        typeaheadInputRef,
        selectorRootRef,
        suppressFilterUpdateOnCloseRef: { current: false },
        closedByTabRef: { current: false },
        tabDirectionRef: { current: 'forward' },
        clearTypeaheadOnly: vi.fn(),
        setIsOpen: vi.fn(),
      })
    )

    typeaheadInputRef.current.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    )

    expect(focusAdjacentTabStopSoon).not.toHaveBeenCalled()
  })

  it('removes the document keydown listener on unmount', () => {
    const addSpy = vi.spyOn(document, 'addEventListener')
    const removeSpy = vi.spyOn(document, 'removeEventListener')

    const { unmount } = renderHook(() =>
      useProjectTypeaheadTabDismiss({
        isOpen: true,
        typeaheadInputRef: { current: null },
        selectorRootRef: { current: null },
        suppressFilterUpdateOnCloseRef: { current: false },
        closedByTabRef: { current: false },
        tabDirectionRef: { current: 'forward' },
        clearTypeaheadOnly: vi.fn(),
        setIsOpen: vi.fn(),
      })
    )

    const tabBinding = addSpy.mock.calls.find((call) => call[0] === 'keydown' && call[2] === true)
    expect(tabBinding).toBeDefined()

    unmount()

    expect(removeSpy).toHaveBeenCalledWith('keydown', tabBinding?.[1], true)

    addSpy.mockRestore()
    removeSpy.mockRestore()
  })
})
