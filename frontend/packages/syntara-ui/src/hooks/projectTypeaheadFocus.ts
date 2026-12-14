/**
 * Selection can remount the project dropdown (toggle label / tooltip update). A module
 * flag lets the new instance finish focus restore that the unmounted instance started.
 *
 * Remount restore: a RefObject proxy / callback focuses the new input as soon as it mounts.
 * Same-node restore (Escape): short timeouts retry focus on the known preferred node only —
 * never a document-wide query — to win PatternFly focus fights after close.
 */
let pendingProjectTypeaheadFocus = false
let projectTypeaheadFocusGeneration = 0

export function isPendingProjectTypeaheadFocus(): boolean {
  return pendingProjectTypeaheadFocus
}

/** Mark that focus should return to the typeahead (remount or same-node Escape path). */
export function startProjectTypeaheadFocusLoop(preferred?: HTMLInputElement | null): void {
  pendingProjectTypeaheadFocus = true
  const generation = (projectTypeaheadFocusGeneration += 1)

  const focusPreferred = () => {
    if (generation !== projectTypeaheadFocusGeneration || !pendingProjectTypeaheadFocus) return
    if (!preferred || !preferred.isConnected || preferred.disabled) return
    if (document.activeElement !== preferred) {
      preferred.focus({ preventScroll: true })
    }
  }

  focusPreferred()

  // Same-node path only: brief retries against the known input (no document.querySelector).
  if (preferred) {
    for (const ms of [0, 16, 50]) {
      window.setTimeout(focusPreferred, ms)
    }
    window.setTimeout(() => {
      if (generation === projectTypeaheadFocusGeneration) {
        pendingProjectTypeaheadFocus = false
      }
    }, 100)
  }
}

export function cancelProjectTypeaheadFocusLoop(): void {
  pendingProjectTypeaheadFocus = false
  projectTypeaheadFocusGeneration += 1
}

/**
 * Called when the typeahead input ref attaches. Completes a pending restore after remount
 * when `preferred` was detached and the short same-node retries could not run.
 */
export function projectTypeaheadInputRefCallback(node: HTMLInputElement | null): void {
  if (!node || node.disabled || !pendingProjectTypeaheadFocus) return
  if (document.activeElement !== node) {
    node.focus({ preventScroll: true })
  }
  pendingProjectTypeaheadFocus = false
  projectTypeaheadFocusGeneration += 1
}

/** @internal Test-only: clear cross-test focus-restore module state. */
export function resetProjectTypeaheadFocusLoop(): void {
  cancelProjectTypeaheadFocusLoop()
}
