import type { ReactNode } from 'react'

type FormPromptRespondPanelFooterStore = Readonly<{
  getSnapshot: () => ReactNode | null
  setFooter: (footer: ReactNode | null) => void
  subscribe: (onStoreChange: () => void) => () => void
}>

export function createFormPromptRespondPanelFooterStore(
  onFooterChange?: (footer: ReactNode | null) => void
): FormPromptRespondPanelFooterStore {
  let footer: ReactNode | null = null
  const listeners = new Set<() => void>()

  return {
    getSnapshot: () => footer,
    setFooter: (next) => {
      if (Object.is(footer, next)) {
        return
      }
      footer = next
      listeners.forEach((listener) => listener())
      onFooterChange?.(next)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const emptyFormPromptRespondPanelFooterStore = createFormPromptRespondPanelFooterStore()
