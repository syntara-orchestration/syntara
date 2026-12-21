import {
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Tab,
} from '@patternfly/react-core'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { routerTestState } from '../../../test/setup'

import { SynDetailsPanel, SynDetailsPanelTabs } from './SynDetailsPanel'

describe('SynDetailsPanel', () => {
  beforeEach(() => {
    routerTestState.pathname = '/story/resource/details'
  })

  it('renders children', () => {
    render(
      <SynDetailsPanel>
        <p>Detail body</p>
      </SynDetailsPanel>
    )

    expect(screen.getByText('Detail body')).toBeInTheDocument()
  })

  it('has no accessibility violations with static content', async () => {
    const { container } = render(
      <SynDetailsPanel>
        <DescriptionList isHorizontal>
          <DescriptionListGroup>
            <DescriptionListTerm>Name</DescriptionListTerm>
            <DescriptionListDescription>example-resource</DescriptionListDescription>
          </DescriptionListGroup>
        </DescriptionList>
      </SynDetailsPanel>
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations with URL tabs', async () => {
    const { container } = render(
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
    )

    expect(await axe(container)).toHaveNoViolations()
  })
})
