import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axe } from 'vitest-axe'

import { createTestRouter } from '../../../test/createTestRouter'

import { BlockedStepTypesAlert } from './BlockedStepTypesAlert'

describe('BlockedStepTypesAlert', () => {
  it('explains a project-scoped restore denial and links to permissions', async () => {
    const { container } = render(<BlockedStepTypesAlert action="restore" isProjectScoped />, {
      wrapper: createTestRouter(),
    })

    expect(await screen.findByRole('heading', { name: /Cannot restore this version/ })).toBeInTheDocument()
    expect(
      screen.getByText(
        "Restoring would copy the steps from this version into a new draft. Your assigned policies don't allow you to edit one or more of those steps in this project."
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check your permissions' })).toHaveAttribute(
      'href',
      '/my-profile/permissions'
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('explains a system-wide publish denial with generic wording', async () => {
    const { container } = render(<BlockedStepTypesAlert action="publish" />, { wrapper: createTestRouter() })

    expect(await screen.findByRole('heading', { name: /Cannot publish this version/ })).toBeInTheDocument()
    expect(
      screen.getByText(
        "Publishing would make this version available to run. Your assigned policies don't allow you to edit one or more of those steps."
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check your permissions' })).toHaveAttribute(
      'href',
      '/my-profile/permissions'
    )
    expect(await axe(container)).toHaveNoViolations()
  })
})
