import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { SaveWorkflowButton } from './SaveWorkflowButton'

const defaultProps = {
  isPending: false,
  isDirty: true,
  isNew: false,
  lastSavedAt: null,
  onSave: vi.fn(),
  canEdit: true,
  editTooltip: 'You need workflow:update permission',
}

describe('SaveWorkflowButton', () => {
  it('renders Save with a save icon', () => {
    render(<SaveWorkflowButton {...defaultProps} />)
    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).toHaveTextContent(/^Save$/)
    expect(within(button).getByRole('img', { hidden: true })).toBeInTheDocument()
  })

  it('shows Saving... when isPending', () => {
    render(<SaveWorkflowButton {...defaultProps} isPending={true} />)
    expect(screen.getByText('Saving...')).toBeInTheDocument()
  })

  it('is aria-disabled when isPending', () => {
    render(<SaveWorkflowButton {...defaultProps} isPending={true} />)
    expect(screen.getByRole('button', { name: /saving/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('is aria-disabled when not dirty and not new', () => {
    render(<SaveWorkflowButton {...defaultProps} isDirty={false} isNew={false} />)
    expect(screen.getByRole('button', { name: /save/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('is not aria-disabled when isDirty is true', () => {
    render(<SaveWorkflowButton {...defaultProps} isDirty={true} />)
    const button = screen.getByRole('button', { name: /save/i })
    expect(button).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('is not aria-disabled when isNew is true even if not dirty', () => {
    render(<SaveWorkflowButton {...defaultProps} isDirty={false} isNew={true} />)
    const button = screen.getByRole('button', { name: /save/i })
    expect(button).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('calls onSave when clicked and canEdit is true', async () => {
    const onSave = vi.fn()
    render(<SaveWorkflowButton {...defaultProps} onSave={onSave} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(onSave).toHaveBeenCalledOnce()
  })

  it('does not call onSave when canEdit is false', async () => {
    const onSave = vi.fn()
    render(<SaveWorkflowButton {...defaultProps} onSave={onSave} canEdit={false} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('is aria-disabled when canEdit is false', () => {
    render(<SaveWorkflowButton {...defaultProps} canEdit={false} />)
    expect(screen.getByRole('button', { name: /save/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('is aria-disabled while project permissions are checking', async () => {
    render(<SaveWorkflowButton {...defaultProps} isCheckingProjectPermissions />)
    const button = screen.getByRole('button', { name: /save/i })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    const user = userEvent.setup()
    await user.hover(button)
    expect(await screen.findByText('Checking permissions for this project.')).toBeInTheDocument()
  })

  it('does not call onSave while project permissions are checking', async () => {
    const onSave = vi.fn()
    render(<SaveWorkflowButton {...defaultProps} onSave={onSave} isCheckingProjectPermissions />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<SaveWorkflowButton {...defaultProps} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('is aria-disabled when isStepEditorOpen is true', () => {
    render(<SaveWorkflowButton {...defaultProps} isStepEditorOpen={true} />)
    expect(screen.getByRole('button', { name: /save/i })).toHaveAttribute('aria-disabled', 'true')
  })

  it('does not call onSave when isStepEditorOpen is true', async () => {
    const onSave = vi.fn()
    render(<SaveWorkflowButton {...defaultProps} onSave={onSave} isStepEditorOpen={true} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /save/i }))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('shows "finish editing" tooltip when isStepEditorOpen is true', async () => {
    render(<SaveWorkflowButton {...defaultProps} isStepEditorOpen={true} />)
    const user = userEvent.setup()
    await user.hover(screen.getByRole('button', { name: /save/i }))
    expect(await screen.findByText(/Finish editing the current step before saving/)).toBeInTheDocument()
  })

  it('keeps the classic "Save workflow" tooltip when controlSize is unset', async () => {
    render(<SaveWorkflowButton {...defaultProps} isDirty={false} isNew={false} />)
    const user = userEvent.setup()
    await user.hover(screen.getByRole('button', { name: /save/i }))
    expect(await screen.findByText('Save workflow')).toBeInTheDocument()
  })

  it('uses the short Save tooltip for the compact QoL toolbar', async () => {
    render(<SaveWorkflowButton {...defaultProps} isDirty={false} isNew={false} controlSize="sm" />)
    const user = userEvent.setup()
    await user.hover(screen.getByRole('button', { name: /save/i }))
    expect(await screen.findByRole('tooltip', { name: 'Save' })).toBeInTheDocument()
  })

  it.each([
    { isDirty: false, label: 'save is disabled' },
    { isDirty: true, label: 'save is enabled' },
  ])('shows last saved timestamp in tooltip when $label', async ({ isDirty }) => {
    const lastSavedAt = '2026-01-15T14:30:00Z'
    render(<SaveWorkflowButton {...defaultProps} isDirty={isDirty} lastSavedAt={lastSavedAt} />)
    const user = userEvent.setup()
    await user.hover(screen.getByRole('button', { name: /save/i }))
    const tooltip = await screen.findByRole('tooltip')
    expect(within(tooltip).getByText('Last saved:')).toBeInTheDocument()
    expect(within(tooltip).getByText(/Jan.*15.*2026/i)).toHaveAttribute('datetime', '2026-01-15T14:30:00.000Z')
  })

  it('has no accessibility violations when disabled', async () => {
    const { container } = render(<SaveWorkflowButton {...defaultProps} canEdit={false} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
