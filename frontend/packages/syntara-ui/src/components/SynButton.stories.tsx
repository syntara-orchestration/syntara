import { Flex } from '@patternfly/react-core'
import { RhUiAddIcon } from '@patternfly/react-icons'
import type { Meta, StoryObj } from '@storybook/tanstack-react'

import { SynButton } from './SynButton'

const meta: Meta<typeof SynButton> = {
  component: SynButton,
  tags: ['autodocs'],
  parameters: {
    docs: {
      description: {
        component:
          'Wraps PatternFly Button with default size="sm". Pass size explicitly when UX approves a non-compact control.',
      },
    },
  },
}
export default meta

type Story = StoryObj<typeof meta>

export const Variants: Story = {
  render: () => (
    <Flex spaceItems={{ default: 'spaceItemsSm' }}>
      <SynButton variant="primary">Primary</SynButton>
      <SynButton variant="secondary">Secondary</SynButton>
      <SynButton variant="danger">Danger</SynButton>
      <SynButton variant="link">Link</SynButton>
      <SynButton variant="plain" icon={<RhUiAddIcon />} aria-label="Add" />
    </Flex>
  ),
}

export const OverriddenSize: Story = {
  render: () => (
    <SynButton variant="primary" size="lg">
      Large (override)
    </SynButton>
  ),
}
