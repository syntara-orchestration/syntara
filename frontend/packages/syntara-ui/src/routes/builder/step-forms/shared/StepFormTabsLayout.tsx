import { Flex, FlexItem, Stack, StackItem, Tab, TabContent, Tabs } from '@patternfly/react-core'
import { useId, useState } from 'react'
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

export function StepFormTabsLayout({
  parametersContent,
  executionContent,
  settingsContent,
  hideSettingsTab,
}: StepFormTabsLayoutProps) {
  const contentId = useId()
  const [activeTabKey, setActiveTabKey] = useState<StepFormTabKey>('parameters')
  const tabBarAction = useStepFormTabBar()
  const showExecutionTab = executionContent !== undefined
  const showSettingsTab = !hideSettingsTab && settingsContent !== undefined
  const panelLayout = useStepEditorPanelLayoutContext()

  const tabs = (
    <Tabs activeKey={activeTabKey} onSelect={(_event, key) => setActiveTabKey(key as StepFormTabKey)}>
      <Tab eventKey="parameters" title="Parameters" tabContentId={`${contentId}-parameters`} />
      {showExecutionTab && <Tab eventKey="execution" title="Execution" tabContentId={`${contentId}-execution`} />}
      {showSettingsTab && <Tab eventKey="settings" title="Settings" tabContentId={`${contentId}-settings`} />}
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
            <TabContent
              id={`${contentId}-parameters`}
              eventKey="parameters"
              activeKey={activeTabKey}
              aria-label="Parameters"
            >
              {activeTabKey === 'parameters' && parametersContent}
            </TabContent>
            {showExecutionTab && (
              <TabContent
                id={`${contentId}-execution`}
                eventKey="execution"
                activeKey={activeTabKey}
                aria-label="Execution"
              >
                {activeTabKey === 'execution' && executionContent}
              </TabContent>
            )}
            {showSettingsTab && (
              <TabContent
                id={`${contentId}-settings`}
                eventKey="settings"
                activeKey={activeTabKey}
                aria-label="Settings"
              >
                {activeTabKey === 'settings' && settingsContent}
              </TabContent>
            )}
          </StackItem>
        </Stack>
      </SynPageBody>
    </Stack>
  )
}
