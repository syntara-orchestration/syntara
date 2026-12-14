import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { createEmptyFormDefinition } from '../../../components/forms/formFieldBuilder/createDefaultField'
import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'
import { FORM_PREVIEW_INCOMPLETE_TOOLTIP } from '../../../forms/isFormDefinitionReadyForPreview'

import { FormPromptNodeForm } from './FormPromptNodeForm'
import { projectResponderEligibility } from './responderEligibilityQueries'
import { FORM_PROMPT_FALLBACK_ENABLE_LINK, FORM_PROMPT_FALLBACK_ENABLED_HELPER } from './shared/stepFieldHelpText'
import { renderWithHeader } from './test-utils/renderWithHeader'
import type { UseResponderEligibilityResult } from './useResponderEligibility'
/** PatternFly 6 Tabs: `aria-controls` panel ids are not resolvable in happy-dom (see TriggerStepForm.test.tsx). */
const axeOptionsPatternFlyTabs = {
  rules: { 'aria-valid-attr-value': { enabled: false } },
} as const

const FORM_PROMPT_FORM_ID = 'form-prompt-step-form'
const defaultFormDefinition = createEmptyFormDefinition()

const { mockWorkflowProjectId } = vi.hoisted(() => {
  const mockWorkflowProjectId: { current: string | undefined } = { current: 'project-1' }
  return { mockWorkflowProjectId }
})

const { mockUseFormPromptSubmitUsers, mockUseApprovalDecideGroups, mockUseResponderEligibility } = vi.hoisted(() => ({
  mockUseFormPromptSubmitUsers: vi.fn(() => ({
    users: [
      { id: 'user-1', username: 'responder1' },
      { id: 'user-2', username: 'responder2' },
    ],
    isLoading: false,
    isPermissionDenied: false,
    error: null,
    refetch: vi.fn(),
  })),
  mockUseApprovalDecideGroups: vi.fn(() => ({
    groups: [
      { id: 'group-1', name: 'operators' },
      { id: 'group-2', name: 'admins' },
    ],
    isLoading: false,
    error: null,
  })),
  mockUseResponderEligibility: vi.fn<() => UseResponderEligibilityResult>(() => ({
    userLookupStatus: 'ready',
    groupLookupStatus: 'ready',
    userIsFetching: false,
    groupIsFetching: false,
    eligibility: {
      eligibleUsernames: new Set(['responder1', 'responder2']),
      knownGroupNames: new Set(['operators', 'admins']),
    },
  })),
}))

vi.mock('./useFormPromptSubmitUsers', () => ({
  useFormPromptSubmitUsers: mockUseFormPromptSubmitUsers,
}))

vi.mock('./useApprovalDecideGroups', () => ({
  useApprovalDecideGroups: mockUseApprovalDecideGroups,
}))

vi.mock('./useResponderEligibility', () => ({
  useResponderEligibility: mockUseResponderEligibility,
}))

vi.mock('../hooks/useWorkflowEngineDefaults', () => ({
  useWorkflowEngineDefaults: () => ({ defaults: null, isLoading: false }),
}))

vi.mock('../../../stores/useWorkflowStore', () => ({
  useWorkflowStore: (selector: (state: { projectId: string | undefined }) => unknown) =>
    selector({ projectId: mockWorkflowProjectId.current }),
}))

vi.mock('./FormPromptPreviewModal', () => ({
  FormPromptPreviewModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div data-testid="form-preview-modal" /> : null,
}))

vi.mock('../../../components/forms/SynFormFieldBuilder', () => ({
  SynFormFieldBuilder: () => <section aria-label="Form field builder">Form field builder</section>,
}))

function renderFormPrompt(ui: ReactElement) {
  return renderWithHeader(ui, { formId: FORM_PROMPT_FORM_ID })
}

async function submitFormPromptForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Submit' }))
}

describe('FormPromptNodeForm', () => {
  const mockOnSubmit = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockWorkflowProjectId.current = 'project-1'
    mockUseFormPromptSubmitUsers.mockReturnValue({
      users: [
        { id: 'user-1', username: 'responder1' },
        { id: 'user-2', username: 'responder2' },
      ],
      isLoading: false,
      isPermissionDenied: false,
      error: null,
      refetch: vi.fn(),
    })
    mockUseResponderEligibility.mockReturnValue({
      userLookupStatus: 'ready',
      groupLookupStatus: 'ready',
      userIsFetching: false,
      groupIsFetching: false,
      eligibility: {
        eligibleUsernames: new Set(['responder1', 'responder2']),
        knownGroupNames: new Set(['operators', 'admins']),
      },
    })
  })

  describe('Rendering', () => {
    it('renders Parameters and Settings tabs', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      expect(screen.getByRole('tab', { name: 'Parameters' })).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: 'Settings' })).toBeInTheDocument()
    })

    it('renders responder users and groups fields', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} projectId="project-1" />)

      expect(screen.getByText('Responder users')).toBeInTheDocument()
      expect(screen.getByText('Responder groups')).toBeInTheDocument()
    })

    it('renders message field and embedded form builder', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      expect(screen.getByRole('textbox', { name: 'Message' })).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Form field builder' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Form fields' })).toBeInTheDocument()
    })

    it('renders the response-window timeout and fallback decision on Parameters', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      expect(screen.getByRole('heading', { name: 'Timeout' })).toBeInTheDocument()
      expect(screen.getByText('Fallback decision')).toBeInTheDocument()
      expect(screen.getByText('Form submission window')).toBeInTheDocument()
    })

    it('does not render a node-level timeout field on Settings', async () => {
      const user = userEvent.setup()
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      await user.click(screen.getByRole('tab', { name: 'Settings' }))

      expect(screen.queryByLabelText('Timeout (seconds)')).not.toBeInTheDocument()
    })

    it('defaults fallback decision to fallback path when continue on failure is off', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      expect(screen.getByRole('button', { name: 'Fallback decision' })).toHaveTextContent('Fallback path')
    })

    it('shows Settings tab content when selected', async () => {
      const user = userEvent.setup()
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      await user.click(screen.getByRole('tab', { name: 'Settings' }))

      expect(screen.queryByText('Expected duration (seconds)')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'On failure behavior' })).toBeInTheDocument()
    })

    it('enables continue on failure from the fallback guidance link', async () => {
      const user = userEvent.setup()
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      await user.click(screen.getByRole('button', { name: FORM_PROMPT_FALLBACK_ENABLE_LINK }))

      expect(screen.getByText(FORM_PROMPT_FALLBACK_ENABLED_HELPER)).toBeInTheDocument()
    })

    it('shows timeout routing warning when continue on failure and submitted path are selected', () => {
      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            settings: { continue_on_failure: true },
            fallback_decision: 'submit',
          }}
        />
      )

      expect(screen.getByRole('heading', { name: 'Warning alert: No response data on timeout' })).toBeInTheDocument()
      expect(
        screen.getByText(
          "On timeout, the step fails and routes to the Submitted path without submitting the form's initial answers. response_data is null, so downstream references to its fields are empty."
        )
      ).toBeInTheDocument()
    })

    it('shows warning alert when user lacks who_can permission', () => {
      mockUseFormPromptSubmitUsers.mockReturnValue({
        users: [],
        isLoading: false,
        isPermissionDenied: true,
        error: null,
        refetch: vi.fn(),
      })

      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} projectId="some-project" />)

      expect(screen.getByText('Dropdown unavailable')).toBeInTheDocument()
      expect(
        screen.getByText("You don't have permission to list responder users. You can still enter usernames manually.")
      ).toBeInTheDocument()
    })

    it('shows project-required info alert when no project is selected', () => {
      mockWorkflowProjectId.current = undefined
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)

      expect(screen.getByText('Project required')).toBeInTheDocument()
      expect(
        screen.getByText('Select a project to load responder users, or enter usernames manually.')
      ).toBeInTheDocument()
    })

    it('forwards projectId prop to useFormPromptSubmitUsers', () => {
      renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} projectId="test-project-123" />)

      expect(mockUseFormPromptSubmitUsers).toHaveBeenCalledWith('test-project-123')
    })

    it('shows summaries and an alert when every assigned responder is invalid', () => {
      mockUseResponderEligibility.mockReturnValue({
        userLookupStatus: 'ready',
        groupLookupStatus: 'ready',
        userIsFetching: false,
        groupIsFetching: false,
        eligibility: {
          eligibleUsernames: new Set(),
          knownGroupNames: new Set(),
        },
      })

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_users: ['inactive-user', 'missing-user'],
            responder_groups: ['missing-group'],
          }}
        />
      )

      expect(screen.getByText('No eligible responders')).toBeInTheDocument()
      expect(screen.getByText('None of the configured responders can submit.')).toBeInTheDocument()
      expect(screen.getByText('2 assigned users can no longer respond to this form.')).toBeInTheDocument()
      expect(screen.getByText('1 assigned group was removed.')).toBeInTheDocument()
      expect(screen.getByText("inactive-user (can't respond)")).toBeInTheDocument()
      expect(screen.getByText("missing-user (can't respond)")).toBeInTheDocument()
    })

    it('shows unverified status and leaves users unmarked when who_can results are incomplete', () => {
      const eligibility = projectResponderEligibility({ items: [], isComplete: false }, { items: [], isComplete: true })
      mockUseResponderEligibility.mockReturnValue({
        userLookupStatus: 'incomplete',
        groupLookupStatus: 'ready',
        userIsFetching: false,
        groupIsFetching: false,
        eligibility,
      })

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_users: ['unknown-user'],
          }}
        />
      )

      expect(screen.getByText("Responder status couldn't be verified")).toBeInTheDocument()
      expect(screen.getByText('Unconfirmed responders are left unmarked.')).toBeInTheDocument()
      expect(screen.getByText('unknown-user')).toBeInTheDocument()
      expect(screen.queryByText('unknown-user (removed)')).not.toBeInTheDocument()
      expect(screen.queryByText("unknown-user (can't respond)")).not.toBeInTheDocument()
    })

    it('shows a confirmed removed group when the user eligibility lookup is incomplete', () => {
      const eligibility = projectResponderEligibility({ items: [], isComplete: false }, { items: [], isComplete: true })
      mockUseResponderEligibility.mockReturnValue({
        userLookupStatus: 'incomplete',
        groupLookupStatus: 'ready',
        userIsFetching: false,
        groupIsFetching: false,
        eligibility,
      })

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_groups: ['deleted-group'],
          }}
        />
      )

      expect(screen.getByText('deleted-group (removed)')).toBeInTheDocument()
      expect(screen.getByText('1 assigned group was removed.')).toBeInTheDocument()
      expect(screen.queryByText("Responder status couldn't be verified")).not.toBeInTheDocument()
    })

    it('shows a confirmed ineligible user when the group directory lookup is incomplete', () => {
      const eligibility = projectResponderEligibility({ items: [], isComplete: true }, { items: [], isComplete: false })
      mockUseResponderEligibility.mockReturnValue({
        userLookupStatus: 'ready',
        groupLookupStatus: 'incomplete',
        userIsFetching: false,
        groupIsFetching: false,
        eligibility,
      })

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_users: ['no-submit-user'],
          }}
        />
      )

      expect(screen.getByText("no-submit-user (can't respond)")).toBeInTheDocument()
      expect(screen.getByText('1 assigned user can no longer respond to this form.')).toBeInTheDocument()
      expect(screen.queryByText("Responder status couldn't be verified")).not.toBeInTheDocument()
    })

    it('keeps an existing group chip normal and explains that member eligibility is unverified', () => {
      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_users: ['missing-user'],
            responder_groups: ['operators'],
          }}
        />
      )

      expect(screen.queryByText('No eligible responders')).not.toBeInTheDocument()
      expect(screen.getByText('operators')).toBeInTheDocument()
      expect(screen.queryByText('operators (membership unverified)')).not.toBeInTheDocument()
      expect(screen.getByText('Membership eligibility has not been verified for 1 existing group.')).toBeInTheDocument()
    })

    it('keeps preview control focusable with tooltip when the form definition is incomplete', async () => {
      const user = userEvent.setup()
      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          initialData={{
            name: 'Form step',
            form_definition: {
              fields: [{ type: FormFieldTypeEnum.TEXT, value_name: '', label: '' }],
            },
          }}
        />
      )

      const previewButton = screen.getByRole('button', { name: 'Preview form' })
      expect(previewButton).toHaveAttribute('aria-disabled', 'true')
      expect(previewButton).not.toBeDisabled()

      await user.hover(previewButton)
      expect(await screen.findByText(FORM_PREVIEW_INCOMPLETE_TOOLTIP)).toBeInTheDocument()

      await user.click(previewButton)
      expect(screen.queryByTestId('form-preview-modal')).not.toBeInTheDocument()
    })
  })

  describe('Form submission', () => {
    it('submits trimmed parameters and fallback_decision', async () => {
      const user = userEvent.setup()
      const formDefinition = defaultFormDefinition

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: '  Collect input  ',
            message: '  Please respond  ',
            form_definition: formDefinition,
            responder_users: ['responder1'],
            responder_groups: ['operators'],
            response_window: 3600,
            settings: { continue_on_failure: true },
            fallback_decision: 'fallback',
            submit_label: 'Send',
            success_message: 'Thanks',
          }}
        />
      )

      await submitFormPromptForm(user)

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledOnce()
      })

      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Collect input',
          message: 'Please respond',
          form_definition: formDefinition,
          responder_users: ['responder1'],
          responder_groups: ['operators'],
          response_window: 3600,
          fallback_decision: 'fallback',
          submit_label: 'Send',
          success_message: 'Thanks',
        })
      )
    })

    it('preserves fallback_decision when continue on failure is off', async () => {
      const user = userEvent.setup()

      renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            settings: { continue_on_failure: false },
            fallback_decision: 'fallback',
          }}
        />
      )

      await submitFormPromptForm(user)

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledOnce()
      })

      expect(mockOnSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          fallback_decision: 'fallback',
        })
      )
    })
  })

  describe('Accessibility', () => {
    it('has no axe violations on Parameters tab (PatternFly Tabs happy-dom limitation)', async () => {
      const { container } = renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} projectId="project-1" />)

      const results = await axe(container, axeOptionsPatternFlyTabs)
      expect(results).toHaveNoViolations()
    })

    it('has no accessibility violations in no-project state', async () => {
      mockWorkflowProjectId.current = undefined
      const { container } = renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} />)
      expect(await screen.findByText('Project required')).toBeInTheDocument()
      const results = await axe(container, axeOptionsPatternFlyTabs)
      expect(results).toHaveNoViolations()
    })

    it('has no accessibility violations when who_can permission is denied', async () => {
      mockUseFormPromptSubmitUsers.mockReturnValue({
        users: [],
        isLoading: false,
        isPermissionDenied: true,
        error: null,
        refetch: vi.fn(),
      })

      const { container } = renderFormPrompt(<FormPromptNodeForm onSubmit={mockOnSubmit} projectId="some-project" />)
      expect(await screen.findByText('Dropdown unavailable')).toBeInTheDocument()
      const results = await axe(container, axeOptionsPatternFlyTabs)
      expect(results).toHaveNoViolations()
    })

    it('has no accessibility violations in the no-eligible-responders state', async () => {
      mockUseResponderEligibility.mockReturnValue({
        userLookupStatus: 'ready',
        groupLookupStatus: 'ready',
        userIsFetching: false,
        groupIsFetching: false,
        eligibility: {
          eligibleUsernames: new Set(),
          knownGroupNames: new Set(),
        },
      })

      const { container } = renderFormPrompt(
        <FormPromptNodeForm
          onSubmit={mockOnSubmit}
          projectId="project-1"
          initialData={{
            name: 'Form step',
            form_definition: defaultFormDefinition,
            responder_users: ['missing-user'],
          }}
        />
      )
      expect(await screen.findByText('No eligible responders')).toBeInTheDocument()
      const results = await axe(container, axeOptionsPatternFlyTabs)
      expect(results).toHaveNoViolations()
    })
  })
})
