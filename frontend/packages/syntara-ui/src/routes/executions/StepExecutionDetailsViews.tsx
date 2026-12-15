import { StackItem, Tab, Tabs, TabTitleText } from '@patternfly/react-core'

import styles from './StepExecutionDetailsPanel.module.css'
import { stepTabPanelId } from './stepTabPanel'

export function StepDetailTabBar({
  activeTab,
  onTabChange,
  isAgenticStep,
  idBase,
}: Readonly<{
  activeTab: 'io' | 'agent-steps'
  onTabChange: (tab: 'io' | 'agent-steps') => void
  isAgenticStep: boolean
  /** Base id used to derive stable tab-button ids and the shared panel id, so the tab/panel relationship is exposed to assistive tech. */
  idBase: string
}>) {
  const panelId = stepTabPanelId(idBase)
  return (
    <StackItem className={styles.tabBar}>
      <Tabs activeKey={activeTab} onSelect={(_e, key) => onTabChange(key as 'io' | 'agent-steps')} variant="default">
        <Tab
          id={`${idBase}-io`}
          tabContentId={panelId}
          eventKey="io"
          title={<TabTitleText>Input/Output</TabTitleText>}
        />
        {isAgenticStep && (
          <Tab
            id={`${idBase}-agent-steps`}
            tabContentId={panelId}
            eventKey="agent-steps"
            title={<TabTitleText>Agent steps</TabTitleText>}
          />
        )}
      </Tabs>
    </StackItem>
  )
}
