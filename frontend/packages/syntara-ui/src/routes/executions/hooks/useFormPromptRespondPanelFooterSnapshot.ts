import { use, useSyncExternalStore, type ReactNode } from 'react'

import { FormPromptRespondPanelFooterStoreContext } from '../formPrompt/formPromptRespondPanelFooterContext'
import { emptyFormPromptRespondPanelFooterStore } from '../formPrompt/formPromptRespondPanelFooterStore'

/** Projected footer content for `SynPanel` `footer` (omit prop when null to avoid an empty `PanelFooter`). */
export function useFormPromptRespondPanelFooterSnapshot(): ReactNode | null {
  const store = use(FormPromptRespondPanelFooterStoreContext) ?? emptyFormPromptRespondPanelFooterStore
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
