import { createContext } from 'react'

import type { createFormPromptRespondPanelFooterStore } from './formPromptRespondPanelFooterStore'

export type FormPromptRespondPanelFooterStore = ReturnType<typeof createFormPromptRespondPanelFooterStore>

export const FormPromptRespondPanelFooterStoreContext = createContext<FormPromptRespondPanelFooterStore | null>(null)
