import { useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'

import { focusAdjacentTabStopSoon } from './projectSelectorUtils'
import { cancelProjectTypeaheadFocusLoop } from './projectTypeaheadFocus'

type UseProjectTypeaheadTabDismissParams = Readonly<{
  isOpen: boolean
  isDisabled?: boolean
  typeaheadInputRef: RefObject<HTMLInputElement | null>
  selectorRootRef: RefObject<HTMLElement | null>
  suppressFilterUpdateOnCloseRef: MutableRefObject<boolean>
  closedByTabRef: MutableRefObject<boolean>
  tabDirectionRef: MutableRefObject<'forward' | 'backward'>
  clearTypeaheadOnly: () => void
  setIsOpen: Dispatch<SetStateAction<boolean>>
}>

export function useProjectTypeaheadTabDismiss({
  isOpen,
  isDisabled,
  typeaheadInputRef,
  selectorRootRef,
  suppressFilterUpdateOnCloseRef,
  closedByTabRef,
  tabDirectionRef,
  clearTypeaheadOnly,
  setIsOpen,
}: UseProjectTypeaheadTabDismissParams): void {
  const isOpenRef = useRef(isOpen)

  useEffect(() => {
    isOpenRef.current = isOpen
  }, [isOpen])

  useEffect(() => {
    const onTabDismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !isOpenRef.current || isDisabled) return
      const input = typeaheadInputRef.current
      const root = selectorRootRef.current
      const active = document.activeElement
      if (!input || !root) return
      if (active !== input && !(active instanceof Node && root.contains(active))) return

      event.preventDefault()
      closedByTabRef.current = true
      tabDirectionRef.current = event.shiftKey ? 'backward' : 'forward'
      cancelProjectTypeaheadFocusLoop()
      suppressFilterUpdateOnCloseRef.current = true
      clearTypeaheadOnly()
      setIsOpen(false)
      focusAdjacentTabStopSoon(input, tabDirectionRef.current)
    }
    document.addEventListener('keydown', onTabDismiss, true)
    return () => document.removeEventListener('keydown', onTabDismiss, true)
  }, [
    clearTypeaheadOnly,
    closedByTabRef,
    isDisabled,
    selectorRootRef,
    setIsOpen,
    suppressFilterUpdateOnCloseRef,
    tabDirectionRef,
    typeaheadInputRef,
  ])
}
