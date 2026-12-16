import {
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Tab,
} from '@patternfly/react-core'
import type { Meta, StoryObj } from '@storybook/tanstack-react'

import { SynPage, SynPageBody } from '../../layout/SynPage'
import { SynPageHeader } from '../../layout/SynPageHeader'

import { SynDetailsPanel, SynDetailsPanelTabs } from './SynDetailsPanel'

const meta: Meta<typeof SynDetailsPanel> = {
  component: SynDetailsPanel,
  parameters: {
    layout: 'fullscreen',
  },
  decorators: [
    (Story) => (
      <SynPage className="sb-syn-page-fill">
        <SynPageHeader title="Resource name" breadcrumbs={[{ label: 'Section' }, { label: 'Resources' }]} />
        <SynPageBody>
          <Story />
        </SynPageBody>
      </SynPage>
    ),
  ],
}

export default meta

type Story = StoryObj<typeof SynDetailsPanel>

export const DetailsTabContent: Story = {
  render: () => (
    <SynDetailsPanel>
      <DescriptionList isHorizontal>
        <DescriptionListGroup>
          <DescriptionListTerm>Name</DescriptionListTerm>
          <DescriptionListDescription>example-resource</DescriptionListDescription>
        </DescriptionListGroup>
      </DescriptionList>
    </SynDetailsPanel>
  ),
}

export const WithUrlTabs: Story = {
  render: () => (
    <SynDetailsPanel>
      <SynDetailsPanelTabs basePath="/story/resource" defaultTab="details" aria-label="Resource details">
        <Tab eventKey="details" title="Details">
          <DescriptionList isHorizontal>
            <DescriptionListGroup>
              <DescriptionListTerm>Type</DescriptionListTerm>
              <DescriptionListDescription>Example</DescriptionListDescription>
            </DescriptionListGroup>
          </DescriptionList>
        </Tab>
        <Tab eventKey="related" title="Related" />
      </SynDetailsPanelTabs>
    </SynDetailsPanel>
  ),
}
