import { Flex, FlexItem, Stack, StackItem, Tab, Tabs } from '@patternfly/react-core'
import { useState } from 'react'
import type { ReactNode } from 'react'

import { SynPageBody } from '../../../../components/layout/SynPage'
import { StepEditorPanelExpandButton } from '../../panels/StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from '../../panels/stepEditorPanelLayoutContextDef'

import { useStepFormTabBar } from './useStepFormTabBar'

type StepFormTabsLayoutProps = {
  parametersContent: ReactNode
  settingsContent?: ReactNode
  /** When true, the Settings tab is not rendered. Use for step types with no configurable settings (e.g. condition, switch). */
  hideSettingsTab?: boolean
}

export function StepFormTabsLayout({ parametersContent, settingsContent, hideSettingsTab }: StepFormTabsLayoutProps) {
  const [activeTabKey, setActiveTabKey] = useState<number>(0)
  const tabBarAction = useStepFormTabBar()
  const panelLayout = useStepEditorPanelLayoutContext()

  return (
    <Stack hasGutter style={{ height: '100%', minHeight: 0, flex: 1 }}>
      <StackItem>
        <Flex justifyContent={{ default: 'justifyContentSpaceBetween' }} alignItems={{ default: 'alignItemsCenter' }}>
          <FlexItem>
            <Tabs activeKey={activeTabKey} onSelect={(_event, key) => setActiveTabKey(Number(key))}>
              <Tab eventKey={0} title="Parameters" />
              {!hideSettingsTab && settingsContent !== undefined && <Tab eventKey={1} title="Settings" />}
            </Tabs>
          </FlexItem>
          <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
            {tabBarAction && <FlexItem>{tabBarAction}</FlexItem>}
            {panelLayout?.isStepEditorPanelLayoutEnabled && (
              <FlexItem>
                <StepEditorPanelExpandButton
                  section="parameters"
                  sectionLayout={panelLayout.sectionLayout}
                  onSectionLayoutChange={panelLayout.onSectionLayoutChange}
                />
              </FlexItem>
            )}
          </Flex>
        </Flex>
      </StackItem>
      <SynPageBody>
        <Stack hasGutter>
          <StackItem>{activeTabKey === 0 ? parametersContent : (settingsContent ?? null)}</StackItem>
        </Stack>
      </SynPageBody>
    </Stack>
  )
}
