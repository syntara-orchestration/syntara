import { StackItem } from '@patternfly/react-core'
import { use, useLayoutEffect, useMemo, type ReactNode } from 'react'

import styles from '../FormPromptResponseContent.module.css'
import { useFormPromptRespondPanelFooterSnapshot } from '../hooks/useFormPromptRespondPanelFooterSnapshot'

import { FormPromptRespondPanelFooterStoreContext } from './formPromptRespondPanelFooterContext'
import { createFormPromptRespondPanelFooterStore } from './formPromptRespondPanelFooterStore'

type FormPromptRespondPanelFooterProviderProps = Readonly<{
  children: ReactNode
  onFooterChange?: (footer: ReactNode | null) => void
}>

/** Bridges submit actions from `FormPromptResponseContent` to `SynPanel` `footer` in `FormPromptSidePanel`. */
export function FormPromptRespondPanelFooterProvider({
  children,
  onFooterChange,
}: FormPromptRespondPanelFooterProviderProps) {
  const store = useMemo(() => createFormPromptRespondPanelFooterStore(onFooterChange), [onFooterChange])

  return <FormPromptRespondPanelFooterStoreContext value={store}>{children}</FormPromptRespondPanelFooterStoreContext>
}

/** Renders projected footer content (prefer `useFormPromptRespondPanelFooterSnapshot` for `SynPanel` `footer`). */
export function FormPromptRespondPanelFooterOutlet() {
  return useFormPromptRespondPanelFooterSnapshot()
}

type FormPromptRespondPanelFooterSlotProps = Readonly<{
  children: ReactNode
}>

/**
 * Renders into the side panel `SynPanel` footer when a provider is present.
 * Falls back to an inline footer when content is rendered outside the side panel (unit tests).
 */
export function FormPromptRespondPanelFooterSlot({ children }: FormPromptRespondPanelFooterSlotProps) {
  const store = use(FormPromptRespondPanelFooterStoreContext)

  useLayoutEffect(() => {
    if (!store) return undefined
    store.setFooter(children)
    return () => store.setFooter(null)
  }, [store, children])

  if (store) {
    return null
  }

  return <StackItem className={styles.footer}>{children}</StackItem>
}

/** Test helper: renders provider content plus projected footer in the document. */
export function FormPromptRespondPanelFooterTestHarness({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <FormPromptRespondPanelFooterProvider>
      {children}
      <FormPromptRespondPanelFooterTestHarnessFooter />
    </FormPromptRespondPanelFooterProvider>
  )
}

function FormPromptRespondPanelFooterTestHarnessFooter() {
  return <FormPromptRespondPanelFooterOutlet />
}
