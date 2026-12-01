import type { MouseEvent, SyntheticEvent } from 'react'

function eventHasNavModifiers(
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'button'>
): boolean {
  return (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (event.button !== undefined && event.button !== 0)
  )
}

/** Returns true when a click uses a modifier key or a non-primary mouse button. */
export function isModifiedNavClick(event: SyntheticEvent | undefined): boolean {
  if (!event) return false

  // Prefer React's coalesced fields so Playwright modifier clicks are detected even when
  // nativeEvent is not a MouseEvent instance in some runtimes.
  if (eventHasNavModifiers(event as MouseEvent)) {
    return true
  }

  const native = event.nativeEvent
  if (typeof globalThis.MouseEvent !== 'undefined' && native instanceof globalThis.MouseEvent) {
    return eventHasNavModifiers(native)
  }

  return false
}
