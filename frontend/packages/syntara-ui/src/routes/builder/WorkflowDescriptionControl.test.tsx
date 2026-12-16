import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { WorkflowDescriptionControl } from './WorkflowDescriptionControl'

async function dismissDescriptionPopover(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Close' }))
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: 'Workflow description' })).not.toBeInTheDocument()
  })
}

function getDescriptionPopoverSurface(): HTMLElement {
  const surface = screen.getByRole('dialog', { name: 'Workflow description' })
  if (!(surface instanceof HTMLElement)) {
    throw new Error('Expected workflow description popover to be open')
  }
  return surface
}

describe('WorkflowDescriptionControl', () => {
  it('renders description info trigger with accessible label', () => {
    render(<WorkflowDescriptionControl description="Pipeline" canEdit onSaveDescription={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'View workflow description' })).toBeInTheDocument()
  })

  it('shows a bottom tooltip on the info trigger before the popover opens', async () => {
    const user = userEvent.setup()
    render(<WorkflowDescriptionControl description="Pipeline" canEdit onSaveDescription={vi.fn()} />)
    await user.hover(screen.getByRole('button', { name: 'View workflow description' }))
    expect(await screen.findByRole('tooltip', { name: 'View or edit workflow description' })).toBeInTheDocument()
  })

  it('does not show the tooltip from focus alone after the popover closes', async () => {
    const user = userEvent.setup()
    render(<WorkflowDescriptionControl description="Pipeline" canEdit onSaveDescription={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: 'View workflow description' })
    await user.click(trigger)
    await dismissDescriptionPopover(user)
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('tooltip', { name: 'View or edit workflow description' })).not.toBeInTheDocument()
  })

  it('preserves in-progress description text after dismiss and resumes edit on reopen', async () => {
    const user = userEvent.setup()
    render(<WorkflowDescriptionControl description="Old" canEdit onSaveDescription={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    let popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    const descriptionField = within(popover).getByLabelText('Description')
    await user.clear(descriptionField)
    await user.type(descriptionField, 'Draft text')
    await dismissDescriptionPopover(user)

    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    popover = getDescriptionPopoverSurface()
    expect(within(popover).getByLabelText('Description')).toHaveValue('Draft text')
  })

  it('discards the draft when Cancel is used', async () => {
    const user = userEvent.setup()
    render(<WorkflowDescriptionControl description="Old" canEdit onSaveDescription={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    await user.clear(within(popover).getByLabelText('Description'))
    await user.type(within(popover).getByLabelText('Description'), 'Abandoned draft')
    await user.click(within(popover).getByRole('button', { name: 'Cancel' }))
    expect(within(popover).getByText('Old')).toBeInTheDocument()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    expect(within(popover).getByLabelText('Description')).toHaveValue('Old')
  })

  it('opens popover with description text, edit link, and documentation when user can edit', async () => {
    const user = userEvent.setup()
    render(
      <WorkflowDescriptionControl
        description="Full pipeline"
        canEdit
        builderDocLink="https://docs.example/builder"
        onSaveDescription={vi.fn()}
      />
    )
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    expect(within(popover).getByText('Full pipeline')).toBeInTheDocument()
    expect(within(popover).getByRole('button', { name: 'Edit description' })).toBeInTheDocument()
    const documentationLink = within(popover).getByRole('link', { name: /Documentation/i })
    expect(documentationLink).toHaveAttribute('href', 'https://docs.example/builder')
    expect(documentationLink).toHaveAttribute('target', '_blank')
  })

  it('reports pending description drafts while the popover edit is dirty', async () => {
    const user = userEvent.setup()
    const onPendingDescriptionChange = vi.fn()
    render(
      <WorkflowDescriptionControl
        description="Old"
        canEdit
        onSaveDescription={vi.fn()}
        onPendingDescriptionChange={onPendingDescriptionChange}
      />
    )

    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    await user.type(within(popover).getByLabelText('Description'), ' draft')

    await waitFor(() => {
      expect(onPendingDescriptionChange).toHaveBeenCalledWith(expect.stringContaining('draft'))
    })

    await user.click(within(popover).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(onPendingDescriptionChange).toHaveBeenCalledWith(null)
    })
  })

  it('edits description inside the popover and applies', async () => {
    const user = userEvent.setup()
    const onSaveDescription = vi.fn()
    render(<WorkflowDescriptionControl description="Old" canEdit onSaveDescription={onSaveDescription} />)
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    const descriptionField = within(popover).getByLabelText('Description')
    await user.clear(descriptionField)
    await user.type(descriptionField, 'New description')
    await user.click(within(popover).getByRole('button', { name: 'Apply' }))
    expect(onSaveDescription).toHaveBeenCalledWith('New description')
  })

  it('rebaselines form defaults when the saved description prop updates', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<WorkflowDescriptionControl description="Old" canEdit onSaveDescription={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    let popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    await user.type(within(popover).getByLabelText('Description'), ' pending')

    // Toolbar save committed the pending draft while the form was still dirty.
    rerender(<WorkflowDescriptionControl description="Old pending" canEdit onSaveDescription={vi.fn()} />)

    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    popover = getDescriptionPopoverSurface()
    expect(within(popover).getByText('Old pending')).toBeInTheDocument()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    expect(within(popover).getByLabelText('Description')).toHaveValue('Old pending')
  })

  it('returns focus to the workflow name field when the popover is dismissed by an outside click', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [workflowName, setWorkflowName] = useState('my-workflow')
      return (
        <>
          <WorkflowDescriptionControl description="Old" canEdit onSaveDescription={vi.fn()} />
          <div data-testid="builder-workflow-name">
            <span className="pf-v6-c-form-control">
              <input
                aria-label="Workflow name"
                value={workflowName}
                onChange={(event) => setWorkflowName(event.target.value)}
              />
            </span>
          </div>
        </>
      )
    }

    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    await user.click(within(popover).getByRole('button', { name: 'Edit description' }))
    await user.type(within(popover).getByLabelText('Description'), ' draft')

    const nameInput = screen.getByRole('textbox', { name: 'Workflow name' })
    await user.click(nameInput)

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Workflow description' })).not.toBeInTheDocument()
    })
    await waitFor(() => {
      expect(nameInput).toHaveFocus()
    })

    await user.keyboard('-renamed')
    expect(nameInput).toHaveValue('my-workflow-renamed')
  })

  it('does not show edit link when user cannot edit', async () => {
    const user = userEvent.setup()
    render(<WorkflowDescriptionControl description="Read only" canEdit={false} onSaveDescription={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'View workflow description' }))
    const popover = getDescriptionPopoverSurface()
    expect(within(popover).getByText('Read only')).toBeInTheDocument()
    expect(within(popover).queryByRole('button', { name: 'Edit description' })).not.toBeInTheDocument()
  })
})
