import { Flex, FlexItem, Stack, StackItem, Tab, Tabs } from '@patternfly/react-core'
import { useId, useState } from 'react'
import type { ReactNode } from 'react'

import { SynPageBody } from '../../../../components/layout/SynPage'

import stepFormStyles from './stepFormStyles.module.css'
import { useStepFormTabBar } from './useStepFormTabBar'

type StepFormTabKey = 'parameters' | 'execution' | 'settings'

type StepFormTabsLayoutProps = Readonly<{
  parametersContent: ReactNode
  /** When provided, inserts an Execution tab between Parameters and Settings. */
  executionContent?: ReactNode
  settingsContent?: ReactNode
  /** When true, the Settings tab is not rendered. Use for step types with no configurable settings (e.g. condition, switch). */
  hideSettingsTab?: boolean
}>

function tabContent(
  activeTabKey: StepFormTabKey,
  parametersContent: ReactNode,
  executionContent: ReactNode | undefined,
  settingsContent: ReactNode | undefined
): ReactNode {
  if (activeTabKey === 'execution') {
    return executionContent ?? null
  }
  if (activeTabKey === 'settings') {
    return settingsContent ?? null
  }
  return parametersContent
}

export function StepFormTabsLayout({
  parametersContent,
  executionContent,
  settingsContent,
  hideSettingsTab,
}: StepFormTabsLayoutProps) {
  const [activeTabKey, setActiveTabKey] = useState<StepFormTabKey>('parameters')
  const tabBarAction = useStepFormTabBar()
  const tabsId = useId()
  const tabId = (key: StepFormTabKey) => `${tabsId}-${key}-tab`
  const panelId = (key: StepFormTabKey) => `${tabsId}-${key}-panel`
  const showExecutionTab = executionContent !== undefined
  const showSettingsTab = !hideSettingsTab && settingsContent !== undefined

  return (
    <Stack hasGutter className={stepFormStyles.nodeFormTabsLayout}>
      <StackItem>
        <Flex justifyContent={{ default: 'justifyContentSpaceBetween' }} alignItems={{ default: 'alignItemsCenter' }}>
          <FlexItem>
            <Tabs activeKey={activeTabKey} onSelect={(_event, key) => setActiveTabKey(key as StepFormTabKey)}>
              <Tab
                id={tabId('parameters')}
                tabContentId={panelId('parameters')}
                eventKey="parameters"
                title="Parameters"
                aria-controls={panelId('parameters')}
              />
              {showExecutionTab && (
                <Tab
                  id={tabId('execution')}
                  tabContentId={panelId('execution')}
                  eventKey="execution"
                  title="Execution"
                  aria-controls={panelId('execution')}
                />
              )}
              {showSettingsTab && (
                <Tab
                  id={tabId('settings')}
                  tabContentId={panelId('settings')}
                  eventKey="settings"
                  title="Settings"
                  aria-controls={panelId('settings')}
                />
              )}
            </Tabs>
          </FlexItem>
          {tabBarAction && <FlexItem>{tabBarAction}</FlexItem>}
        </Flex>
      </StackItem>
      <SynPageBody className={stepFormStyles.nodeFormTabsBody}>
        <div
          id={panelId(activeTabKey)}
          role="tabpanel"
          aria-labelledby={`pf-tab-${activeTabKey}-${tabId(activeTabKey)}`}
          className={stepFormStyles.nodeFormParametersStack}
        >
          <Stack hasGutter className={stepFormStyles.nodeFormParametersStack}>
            <StackItem className={stepFormStyles.nodeFormParametersItem}>
              {tabContent(activeTabKey, parametersContent, executionContent, settingsContent)}
            </StackItem>
          </Stack>
        </div>
      </SynPageBody>
    </Stack>
  )
}
