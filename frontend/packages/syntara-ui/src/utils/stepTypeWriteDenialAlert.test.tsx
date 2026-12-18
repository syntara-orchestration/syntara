import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { createTestRouter } from '../test/createTestRouter'

import { getStepTypeWriteDenialAlert } from './stepTypeWriteDenialAlert'

describe('getStepTypeWriteDenialAlert', () => {
  it.each([
    {
      title: 'Failed to publish workflow',
      isProjectScoped: true,
      context: undefined,
      message: "This workflow contains step types that your assigned policies don't allow you to edit in this project.",
    },
    {
      title: 'Failed to unpublish workflow',
      isProjectScoped: false,
      context: undefined,
      message: "This workflow contains step types that your assigned policies don't allow you to edit.",
    },
    {
      title: 'Failed to delete workflow',
      isProjectScoped: true,
      context: { workflowName: 'Payments review' },
      message:
        'The workflow "Payments review" contains step types that your assigned policies don\'t allow you to edit in this project.',
    },
  ])(
    'renders $title with scope-aware copy and a profile link',
    async ({ title, context, isProjectScoped, message }) => {
      const alert = getStepTypeWriteDenialAlert(
        { code: 'NODE_KIND_WRITE_DENIED', is_project_scoped: isProjectScoped },
        title,
        context
      )

      expect(alert?.title).toBe(title)
      const { container } = render(alert?.description, { wrapper: createTestRouter() })
      expect(await screen.findByRole('link', { name: 'Check your permissions' })).toHaveAttribute(
        'href',
        '/my-profile/permissions'
      )
      expect(container).toHaveTextContent(`${message} Check your permissions.`)
    }
  )

  it('leaves unrelated errors to the caller', () => {
    expect(getStepTypeWriteDenialAlert({ code: 'FORBIDDEN' }, 'Failed to delete workflow')).toBeUndefined()
  })
})
