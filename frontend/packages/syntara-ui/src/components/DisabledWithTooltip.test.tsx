import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { permissionTooltip } from '../hooks/permissionUtils'

import { DisabledWithTooltip } from './DisabledWithTooltip'
import { SynButton } from './SynButton'

describe('DisabledWithTooltip', () => {
  it('renders children directly when not disabled', () => {
    render(
      <DisabledWithTooltip isDisabled={false} content="You need access">
        <SynButton>Delete</SynButton>
      </DisabledWithTooltip>
    )

    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('wraps children in a tooltip when disabled', async () => {
    const user = userEvent.setup()

    render(
      <DisabledWithTooltip isDisabled content="You need workflow:delete permission">
        <SynButton isAriaDisabled>Delete</SynButton>
      </DisabledWithTooltip>
    )

    const button = screen.getByRole('button', { name: 'Delete' })
    expect(button).toBeInTheDocument()

    await user.hover(button)

    expect(await screen.findByText('You need workflow:delete permission')).toBeInTheDocument()
  })

  it('has no accessibility violations when not disabled', async () => {
    const { container } = render(
      <DisabledWithTooltip isDisabled={false} content="tooltip text">
        <SynButton>Action</SynButton>
      </DisabledWithTooltip>
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations when disabled', async () => {
    const { container } = render(
      <DisabledWithTooltip isDisabled content="tooltip text">
        <SynButton isAriaDisabled>Action</SynButton>
      </DisabledWithTooltip>
    )

    expect(await axe(container)).toHaveNoViolations()
  })

  it('renders ReactNode content in tooltip', async () => {
    const user = userEvent.setup()

    render(
      <DisabledWithTooltip
        isDisabled
        content={
          <>
            Finish editing
            <br />
            Last saved 5 min ago
          </>
        }
      >
        <SynButton isAriaDisabled>Save</SynButton>
      </DisabledWithTooltip>
    )

    await user.hover(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/Finish editing/)).toBeInTheDocument()
    expect(screen.getByText(/Last saved 5 min ago/)).toBeInTheDocument()
  })

  it('passes position prop to tooltip', async () => {
    const user = userEvent.setup()

    render(
      <DisabledWithTooltip isDisabled content="bottom tooltip" position="bottom">
        <SynButton isAriaDisabled>Run</SynButton>
      </DisabledWithTooltip>
    )

    await user.hover(screen.getByRole('button', { name: 'Run' }))
    expect(await screen.findByText('bottom tooltip')).toBeInTheDocument()
  })
})

describe('permissionTooltip', () => {
  it('formats the standard permission tooltip message', () => {
    const result = permissionTooltip('delete this workflow', 'workflow:delete')
    expect(result).toBe(
      'To delete this workflow, you need a role with the workflow:delete policy. Contact your Admin to request access.'
    )
  })

  it('handles different action and policy combinations', () => {
    const result = permissionTooltip('create a credential', 'credential:create')
    expect(result).toBe(
      'To create a credential, you need a role with the credential:create policy. Contact your Admin to request access.'
    )
  })
})
