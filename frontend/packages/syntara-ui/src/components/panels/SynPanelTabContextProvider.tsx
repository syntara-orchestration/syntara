import { useId, useMemo, type ReactNode } from 'react'

import { SynPanelTabContext, type SynPanelTabContextValue } from './SynPanelTabContext'

/** Registers tab panel DOM ids for `SynListPanelView` + URL tabs under list or detail panels. */
export function SynPanelTabContextProvider({ children }: Readonly<{ children: ReactNode }>) {
  const uid = useId()
  const value = useMemo<SynPanelTabContextValue>(
    () => ({ getPanelId: (eventKey: string) => `${uid}-tab-panel-${eventKey}` }),
    [uid]
  )
  return <SynPanelTabContext.Provider value={value}>{children}</SynPanelTabContext.Provider>
}
