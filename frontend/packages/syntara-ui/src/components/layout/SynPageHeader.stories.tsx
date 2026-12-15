import { Button, Switch } from '@patternfly/react-core'
import type { Meta, StoryObj } from '@storybook/tanstack-react'
import { useState } from 'react'

import { SynKebabMenu } from '../SynKebabMenu'

import { SynPageHeader } from './SynPageHeader'

function SwitchToggleHeader() {
  const [enabled, setEnabled] = useState(true)
  return (
    <SynPageHeader
      title="Page title"
      toolbar={
        <Switch
          id="page-header-example-switch"
          label="Enabled"
          isChecked={enabled}
          onChange={(_event, checked) => setEnabled(checked)}
        />
      }
    />
  )
}

const kebabActions = [
  { key: 'edit', title: 'Edit', onClick: () => {} },
  { key: 'duplicate', title: 'Duplicate', onClick: () => {} },
  { key: 'sep', isSeparator: true },
  { key: 'delete', title: 'Delete', isDanger: true, onClick: () => {} },
]

const LONG_DETAIL_TITLE =
  'production-openshift-cluster-west-2-integration-with-an-unreasonably-long-automation-name-for-layout-regression'

function LongTitleDetailPageHeader() {
  const [enabled, setEnabled] = useState(true)
  return (
    <SynPageHeader
      title={LONG_DETAIL_TITLE}
      breadcrumbs={[{ label: 'Integrations', href: '/configuration/integrations' }, { label: LONG_DETAIL_TITLE }]}
      toolbar={
        <>
          <Switch
            id="long-title-detail-switch"
            label="Enabled"
            isChecked={enabled}
            onChange={(_event, checked) => setEnabled(checked)}
          />
          <Button variant="secondary">Edit</Button>
          <SynKebabMenu aria-label="More actions" actions={kebabActions} />
        </>
      }
    />
  )
}

function DetailPageToolbarHeader() {
  const [enabled, setEnabled] = useState(true)
  return (
    <SynPageHeader
      title="my-credential"
      breadcrumbs={[{ label: 'Credentials', href: '/credentials' }, { label: 'my-credential' }]}
      toolbar={
        <>
          <Switch
            id="detail-page-example-switch"
            label="Enabled"
            isChecked={enabled}
            onChange={(_event, checked) => setEnabled(checked)}
          />
          <Button variant="secondary">Edit</Button>
          <SynKebabMenu aria-label="More actions" actions={kebabActions} />
        </>
      }
    />
  )
}

const meta: Meta<typeof SynPageHeader> = {
  component: SynPageHeader,
  tags: ['autodocs'],
  args: {
    title: 'Page title',
  },
  parameters: {
    docs: {
      description: {
        component:
          'Page header with title, optional breadcrumbs, and an optional toolbar slot for page-level actions.\n\n' +
          '**Button placement:** In page headers, the primary action must always be the **rightmost** button. ' +
          'Place secondary buttons to its left. This is the opposite of modals and full-page forms, where the primary button is leftmost.',
      },
    },
  },
}
export default meta

type Story = StoryObj<typeof meta>

export const Default: Story = {
  parameters: {
    docs: { description: { story: 'Title-only header — no breadcrumbs and no toolbar.' } },
  },
}

export const PrimaryAction: Story = {
  name: 'Toolbar — primary action',
  parameters: {
    docs: {
      description: {
        story: 'A single primary action in the toolbar. Typical on list pages where the main action is "Create".',
      },
    },
  },
  args: {
    toolbar: <Button variant="primary">Create workflow</Button>,
  },
}

export const SecondaryAction: Story = {
  name: 'Toolbar — secondary action',
  parameters: {
    docs: {
      description: {
        story:
          'A single secondary action. Typical on detail pages where the only header-level action is an edit or export.',
      },
    },
  },
  args: {
    toolbar: <Button variant="secondary">Edit</Button>,
  },
}

export const WithToolbar: Story = {
  name: 'Toolbar — primary + secondary',
  parameters: {
    docs: {
      description: {
        story: 'Secondary actions appear to the left; the primary action is always rightmost.',
      },
    },
  },
  args: {
    toolbar: (
      <>
        <Button variant="secondary">Export</Button>
        <Button variant="primary">Create</Button>
      </>
    ),
  },
}

export const WithSwitch: Story = {
  name: 'Toolbar — switch',
  parameters: {
    docs: {
      description: {
        story:
          'A switch lets users toggle a resource state (e.g. enabled/disabled) directly from the page header without opening a dialog.',
      },
    },
  },
  render: () => <SwitchToggleHeader />,
}

export const WithKebab: Story = {
  name: 'Toolbar — kebab menu',
  parameters: {
    docs: {
      description: {
        story:
          'A kebab menu groups infrequent or destructive actions that would clutter the toolbar if shown as buttons.',
      },
    },
  },
  args: {
    toolbar: <SynKebabMenu aria-label="More actions" actions={kebabActions} />,
  },
}

export const LongTitleDetailPage: Story = {
  name: 'Detail page — long title + toolbar',
  parameters: {
    docs: {
      description: {
        story:
          'Regression guard for detail pages: a very long resource name wraps across lines while toolbar controls keep their natural width and stay visible without overlapping.',
      },
    },
  },
  render: () => <LongTitleDetailPageHeader />,
}

export const DetailPageToolbar: Story = {
  name: 'Toolbar — switch + action + kebab (detail page)',
  parameters: {
    docs: {
      description: {
        story:
          'Detail page pattern: a switch for resource state, a secondary action button, and a kebab for overflow actions — all together in the toolbar.',
      },
    },
  },
  render: () => <DetailPageToolbarHeader />,
}

export const WithBreadcrumbs: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'Breadcrumb trail renders above the title. Use on detail and form pages where context helps orient the user.',
      },
    },
  },
  args: {
    title: 'Create user',
    breadcrumbs: [
      { label: 'Access management', href: '/access-management' },
      { label: 'Users', href: '/access-management/users' },
      { label: 'Create user' },
    ],
  },
}

export const WithBreadcrumbsAndToolbar: Story = {
  parameters: {
    docs: {
      description: {
        story: 'The same button order rule applies when breadcrumbs are present: secondary left, primary rightmost.',
      },
    },
  },
  args: {
    title: 'Edit workflow',
    breadcrumbs: [
      { label: 'Automation', href: '/automation' },
      { label: 'Workflows', href: '/automation/workflows' },
      { label: 'Edit workflow' },
    ],
    toolbar: (
      <>
        <Button variant="link">Cancel</Button>
        <Button variant="primary">Save</Button>
      </>
    ),
  },
}

export const SingleBreadcrumbHidden: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'A single breadcrumb item is below the two-item threshold — `SynPageBreadcrumbs` renders nothing and only the title shows.',
      },
    },
  },
  args: {
    title: 'Users',
    breadcrumbs: [{ label: 'Access management', href: '/access-management' }],
  },
}

function WorkflowsPageHeader() {
  return (
    <SynPageHeader
      title="Workflows"
      projectSelector={
        <Button
          variant="plain"
          style={{
            border: '1px solid var(--pf-t--global--border--color--default)',
            paddingInline: 'var(--pf-t--global--spacer--sm)',
          }}
        >
          Project: All projects
        </Button>
      }
      toolbar={
        <>
          <Button variant="secondary">Import workflow</Button>
          <Button variant="primary">Create workflow</Button>
          <SynKebabMenu aria-label="Project actions" actions={kebabActions} />
        </>
      }
    />
  )
}

export const WorkflowsMultiAction: Story = {
  name: 'List page — Workflows (title + selector + import + create + kebab)',
  parameters: {
    docs: {
      description: {
        story:
          'Regression guard for AAP-102993: Workflows header with project selector and three toolbar actions. ' +
          'At narrow/mobile widths, the toolbar moves below the title/selector and actions wrap without clipping or overlap.',
      },
    },
  },
  render: () => <WorkflowsPageHeader />,
}
