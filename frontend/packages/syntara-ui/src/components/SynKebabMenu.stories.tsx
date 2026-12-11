import { Content } from '@patternfly/react-core'
import { RhUiDuplicateIcon, RhUiEditIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import type { Meta, StoryObj } from '@storybook/tanstack-react'
import { createRootRoute, createRoute, useRouterState } from '@tanstack/react-router'
import { fn } from 'storybook/test'

import { IconLabel } from './IconLabel'
import type { KebabAction } from './SynKebabMenu'
import { SynKebabMenu } from './SynKebabMenu'

const rootRoute = createRootRoute()
const mockRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '$',
})

const meta: Meta<typeof SynKebabMenu> = {
  component: SynKebabMenu,
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <div
        style={{
          minHeight: 250,
          display: 'flex',
          justifyContent: 'flex-end',
          alignItems: 'flex-start',
          padding: 'var(--pf-t--global--spacer--md)',
        }}
      >
        <Story />
      </div>
    ),
  ],
  parameters: {
    tanstack: {
      router: { route: mockRoute },
    },
    docs: {
      description: {
        component:
          'A kebab (three-dot) dropdown menu for row-level or contextual actions.\n\n' +
          'Supports normal items, in-app route items, danger items, separators, disabled items with tooltips, ' +
          'and aria-disabled items that remain focusable for assistive technology. Route items use `SynLink` ' +
          'to preserve single-page navigation and modified-click browser behavior.',
      },
    },
  },
  args: {
    'aria-label': 'Actions',
  },
}

export default meta
type Story = StoryObj<typeof SynKebabMenu>

const defaultActions: KebabAction[] = [
  { key: 'edit', title: <IconLabel icon={<RhUiEditIcon />}>Edit resource</IconLabel>, onClick: fn() },
  { key: 'duplicate', title: <IconLabel icon={<RhUiDuplicateIcon />}>Duplicate resource</IconLabel>, onClick: fn() },
  { key: 'sep', isSeparator: true },
  {
    key: 'delete',
    title: <IconLabel icon={<RhUiTrashIcon />}>Delete resource</IconLabel>,
    isDanger: true,
    onClick: fn(),
  },
]

export const Default: Story = {
  args: { actions: defaultActions },
}

export const WithDisabledItems: Story = {
  args: {
    actions: [
      {
        key: 'edit',
        title: <IconLabel icon={<RhUiEditIcon />}>Edit resource</IconLabel>,
        isAriaDisabled: true,
        tooltipProps: { content: 'You do not have permission to edit this resource (requires resource:update)' },
      },
      { key: 'sep', isSeparator: true },
      {
        key: 'delete',
        title: <IconLabel icon={<RhUiTrashIcon />}>Delete resource</IconLabel>,
        isDanger: true,
        isAriaDisabled: true,
        tooltipProps: { content: 'You do not have permission to delete this resource (requires resource:delete)' },
      },
    ],
    'aria-label': 'Actions (disabled)',
  },
}

export const AllEnabled: Story = {
  args: {
    actions: [
      { key: 'edit', title: 'Edit resource', onClick: fn() },
      { key: 'duplicate', title: 'Duplicate resource', onClick: fn() },
      { key: 'export', title: 'Export resource', onClick: fn() },
    ],
    'aria-label': 'Actions (all enabled)',
  },
}

function RouteActionExample() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--pf-t--global--spacer--md)' }}>
      <SynKebabMenu
        aria-label="Integration actions"
        actions={[{ key: 'edit', title: 'Edit integration', href: '/configuration/integrations/example/edit' }]}
      />
      <Content component="p">Current route: {pathname}</Content>
    </div>
  )
}

export const WithRouteAction: Story = {
  render: () => <RouteActionExample />,
}
