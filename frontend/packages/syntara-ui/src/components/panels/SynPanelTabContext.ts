import { createContext, use } from 'react'

export type SynPanelTabContextValue = {
  getPanelId: (eventKey: string) => string
}

export const SynPanelTabContext = createContext<SynPanelTabContextValue | null>(null)

export function useSynPanelTabContext() {
  return use(SynPanelTabContext)
}
