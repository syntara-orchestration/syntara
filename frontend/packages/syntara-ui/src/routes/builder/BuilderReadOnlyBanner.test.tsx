import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { createTestRouter } from '../../test/createTestRouter'

import { BuilderReadOnlyBanner } from './BuilderReadOnlyBanner'

vi.mock('@tanstack/react-router', async () => vi.importActual('@tanstack/react-router'))

describe('BuilderReadOnlyBanner', () => {
  it('keeps an empty status region mounted when editing is available', () => {
    render(<BuilderReadOnlyBanner canEdit={true} isLoading={false} isBuiltin={false} />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.queryByText('You are viewing this workflow in read-only mode.')).not.toBeInTheDocument()
  })

  it('keeps the status region quiet while the permission check is pending', () => {
    render(<BuilderReadOnlyBanner canEdit={false} isLoading={true} isBuiltin={false} />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('announces denial, check failure, and recovery through the same region without changing focus', async () => {
    const user = userEvent.setup()
    function content(canEdit: boolean, isLoading: boolean, permissionCheckError = false) {
      return (
        <>
          <button type="button">Inspect workflow</button>
          <BuilderReadOnlyBanner
            canEdit={canEdit}
            isLoading={isLoading}
            isBuiltin={false}
            permissionCheckError={permissionCheckError}
          />
        </>
      )
    }
    const { rerender } = render(content(true, false))
    const status = screen.getByRole('status')
    await user.tab()

    rerender(content(false, true))
    expect(status).toBeEmptyDOMElement()
    rerender(content(false, false))
    expect(status).toHaveTextContent('Editing is unavailable.')
    rerender(content(false, false, true))
    expect(status).toHaveTextContent('Unable to check step-type permissions.')
    rerender(content(false, true))
    expect(status).toBeEmptyDOMElement()
    rerender(content(true, false))
    expect(status).toHaveTextContent('Editing access restored.')
    expect(screen.getByRole('status')).toBe(status)
    expect(screen.getByRole('button', { name: 'Inspect workflow' })).toHaveFocus()
  })

  it('renders builtin title when isBuiltin is true', () => {
    render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={true} />)
    expect(screen.getByText('This is a built-in workflow.')).toBeInTheDocument()
  })

  it.each([true, false])(
    'announces the blocked step-type read-only reason with project scope %s',
    async (isProjectScoped) => {
      const content = (isLoading: boolean) => (
        <BuilderReadOnlyBanner
          canEdit={false}
          isLoading={isLoading}
          isBuiltin={false}
          hasBlockedStepTypes={!isLoading}
          isProjectScoped={isProjectScoped}
        />
      )
      const { rerender } = render(content(true), { wrapper: createTestRouter() })
      expect(await screen.findByRole('status')).toBeEmptyDOMElement()

      rerender(content(false))

      const qualifier = isProjectScoped ? ' in this project' : ''
      expect(await screen.findByRole('status')).toHaveTextContent(
        `Editing is unavailable. This workflow is read-only because it contains step types that your assigned policies don't allow you to edit${qualifier}.`
      )
    }
  )

  it('re-announces when blocked step types settle after the workflow permission check', async () => {
    const content = (isLoading: boolean, hasBlockedStepTypes: boolean, isProjectScoped?: boolean) => (
      <BuilderReadOnlyBanner
        canEdit={false}
        isLoading={isLoading}
        isBuiltin={false}
        hasBlockedStepTypes={hasBlockedStepTypes}
        isProjectScoped={isProjectScoped}
      />
    )
    const { rerender } = render(content(true, false), { wrapper: createTestRouter() })
    expect(await screen.findByRole('status')).toBeEmptyDOMElement()

    rerender(content(false, false))
    expect(await screen.findByRole('status')).toHaveTextContent('Editing is unavailable. This workflow is read-only.')

    rerender(content(false, true, true))
    expect(await screen.findByRole('status')).toHaveTextContent(
      "Editing is unavailable. This workflow is read-only because it contains step types that your assigned policies don't allow you to edit in this project."
    )
  })

  it('renders built-in messaging when a built-in workflow includes blocked step types', () => {
    render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={true} hasBlockedStepTypes />)
    expect(screen.getByText('Built-in workflows cannot be modified.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'permissions' })).not.toBeInTheDocument()
  })

  it('renders read-only title when not builtin and cannot edit', () => {
    render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={false} />)
    expect(screen.getByText('You are viewing this workflow in read-only mode.')).toBeInTheDocument()
  })

  it('renders permission body text when not builtin and cannot edit', () => {
    render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={false} />)
    expect(
      screen.getByText(
        'You do not have permission to edit this workflow. Contact your administrator to request access.'
      )
    ).toBeInTheDocument()
  })

  it.each([true, false])('links to profile permissions for a denial with project scope %s', async (isProjectScoped) => {
    const user = userEvent.setup()
    const { container } = render(
      <BuilderReadOnlyBanner
        canEdit={false}
        isLoading={false}
        isBuiltin={false}
        hasBlockedStepTypes
        isProjectScoped={isProjectScoped}
      />,
      { wrapper: createTestRouter() }
    )

    const permissionsLink = await screen.findByRole('link', { name: 'permissions' })
    expect(permissionsLink).toHaveAttribute('href', '/my-profile/permissions')
    await user.tab()
    expect(permissionsLink).toHaveFocus()
    expect(screen.getByText('Info alert:')).toBeInTheDocument()
    expect(screen.getByText('You are viewing this workflow in read-only mode.')).toBeInTheDocument()
    const qualifier = isProjectScoped ? ' in this project' : ''
    const description = `This workflow contains step types that your assigned policies don't allow you to edit${qualifier}. Check your permissions.`
    expect(screen.getByText((_, element) => element?.textContent === description)).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('offers a retry action when permission checks fail', async () => {
    const user = userEvent.setup()
    const onRetryPermissionCheck = vi.fn()
    render(
      <BuilderReadOnlyBanner
        canEdit={false}
        isLoading={false}
        isBuiltin={false}
        permissionCheckError
        onRetryPermissionCheck={onRetryPermissionCheck}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Retry permission check' }))

    expect(onRetryPermissionCheck).toHaveBeenCalledOnce()
  })

  it('has no accessibility violations when showing builtin banner', async () => {
    const { container } = render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={true} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations when showing read-only banner', async () => {
    const { container } = render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={false} />)
    expect(await axe(container)).toHaveNoViolations()
  })

  describe('while a step editor is open', () => {
    const readOnlyTitle = 'You are viewing this workflow in read-only mode.'

    it('leaves the blocked step types notice to the step editor and brings it back when the editor closes', async () => {
      const banner = (isStepEditorOpen: boolean) => (
        <BuilderReadOnlyBanner
          canEdit={false}
          isLoading={false}
          isBuiltin={false}
          hasBlockedStepTypes
          isStepEditorOpen={isStepEditorOpen}
        />
      )
      const { rerender } = render(banner(true), { wrapper: createTestRouter() })

      expect(await screen.findByRole('status')).toBeInTheDocument()
      expect(screen.queryByText(readOnlyTitle)).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'permissions' })).not.toBeInTheDocument()

      rerender(banner(false))

      expect(await screen.findByText(readOnlyTitle)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'permissions' })).toBeInTheDocument()
    })

    it('leaves the missing workflow permission notice to the step editor', () => {
      render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin={false} isStepEditorOpen />)

      expect(screen.queryByText(readOnlyTitle)).not.toBeInTheDocument()
    })

    it('keeps the built-in workflow notice, which the step editor does not give', () => {
      render(<BuilderReadOnlyBanner canEdit={false} isLoading={false} isBuiltin isStepEditorOpen />)

      expect(screen.getByText('This is a built-in workflow.')).toBeInTheDocument()
    })

    it('keeps a failed permission check and its retry action', () => {
      render(
        <BuilderReadOnlyBanner
          canEdit={false}
          isLoading={false}
          isBuiltin={false}
          permissionCheckError
          onRetryPermissionCheck={vi.fn()}
          isStepEditorOpen
        />
      )

      expect(screen.getByRole('button', { name: 'Retry permission check' })).toBeInTheDocument()
    })

    it('keeps the note that a run uses the last saved version', () => {
      render(
        <BuilderReadOnlyBanner
          canEdit={false}
          isLoading={false}
          isBuiltin={false}
          runUsesSavedVersion
          isStepEditorOpen
        />
      )

      expect(screen.getByText(/Run uses the last saved version\./)).toBeInTheDocument()
    })
  })
})
