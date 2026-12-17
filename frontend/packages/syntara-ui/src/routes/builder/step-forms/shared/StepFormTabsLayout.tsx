import { Flex, FlexItem, Stack, StackItem, Tab, Tabs } from '@patternfly/react-core'
import { useState } from 'react'
import type { ReactNode } from 'react'

import { SynPageBody } from '../../../../components/layout/SynPage'
import panelStyles from '../../panels/panels.module.css'
import { StepEditorPanelExpandButton } from '../../panels/StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from '../../panels/stepEditorPanelLayoutContextDef'

import stepFormStyles from './stepFormStyles.module.css'
import styles from './StepFormTabsLayout.module.css'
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
  const showExecutionTab = executionContent !== undefined
  const showSettingsTab = !hideSettingsTab && settingsContent !== undefined
  const panelLayout = useStepEditorPanelLayoutContext()

  const tabs = (
    <Tabs activeKey={activeTabKey} onSelect={(_event, key) => setActiveTabKey(key as StepFormTabKey)}>
      <Tab eventKey="parameters" title="Parameters" />
      {showExecutionTab && <Tab eventKey="execution" title="Execution" />}
      {showSettingsTab && <Tab eventKey="settings" title="Settings" />}
    </Tabs>
  )

  return (
    <Stack hasGutter className={stepFormStyles.nodeFormTabsLayout}>
      <StackItem>
        {panelLayout?.isStepEditorPanelLayoutEnabled ? (
          <div data-testid="step-form-tabs-header" className={panelStyles.panelHeaderGrid}>
            <div className={panelStyles.panelHeaderTitle}>
              <Flex
                alignItems={{ default: 'alignItemsCenter' }}
                flexWrap={{ default: 'wrap' }}
                gap={{ default: 'gapSm' }}
              >
                <FlexItem className={styles.tabsCluster}>{tabs}</FlexItem>
                {tabBarAction ? <FlexItem className={styles.runStepAction}>{tabBarAction}</FlexItem> : null}
              </Flex>
            </div>
            <div className={`${panelStyles.panelHeaderActions} ${styles.expandAction}`}>
              <StepEditorPanelExpandButton
                section="parameters"
                sectionLayout={panelLayout.sectionLayout}
                onSectionLayoutChange={panelLayout.onSectionLayoutChange}
              />
            </div>
          </div>
        ) : (
          <Flex justifyContent={{ default: 'justifyContentSpaceBetween' }} alignItems={{ default: 'alignItemsCenter' }}>
            <FlexItem>{tabs}</FlexItem>
            {tabBarAction ? (
              <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
                <FlexItem>{tabBarAction}</FlexItem>
              </Flex>
            ) : null}
          </Flex>
        )}
      </StackItem>
      <SynPageBody className={stepFormStyles.nodeFormTabsBody}>
        <Stack hasGutter className={stepFormStyles.nodeFormParametersStack}>
          <StackItem className={stepFormStyles.nodeFormParametersItem}>
            {tabContent(activeTabKey, parametersContent, executionContent, settingsContent)}
          </StackItem>
        </Stack>
      </SynPageBody>
    </Stack>
  )
}
