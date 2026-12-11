import { TriggerTypeEnum } from '@syntara/contracts'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import { submitForm } from '../../../test/submit-form'
import { isValidWebhookPath } from '../../../utils/webhookPath'

import { ServiceAccountSelect } from './ServiceAccountSelect'
import { renderWithHeader } from './test-utils/renderWithHeader'
import { TriggerStepForm } from './TriggerStepForm'

// Mock ExpandableCodeEditor (moved to ../components/ after refactor)
vi.mock('../components/ExpandableCodeEditor', () => ({
  ExpandableCodeEditor: ({
    code,
    onCodeChange,
    ariaLabel,
  }: {
    code: string
    onCodeChange: (value: string) => void
    ariaLabel?: string
  }) => (
    <textarea
      data-testid="json-schema-editor"
      aria-label={ariaLabel}
      value={code}
      onChange={(e) => onCodeChange(e.target.value)}
    />
  ),
}))

// Mock backendUrl
vi.mock('../../../utils/backendUrl', () => ({
  WEBHOOK_BASE_URL: 'https://example.com/api/v1/webhooks',
  backendOrigin: 'https://example.com',
}))

// Mock ServiceAccountSelect to avoid async state updates from useQuery/useCanI.
// Render a static control so FormGroup label `for` / `fieldId` association is wired in tests.
vi.mock('./ServiceAccountSelect', () => ({
  ServiceAccountSelect: vi.fn(({ id }: { id: string }) => <input type="text" id={id} readOnly value="" />),
}))

// Mock ScheduleBuilderFields
vi.mock('../../../components/forms/ScheduleBuilderFields', () => ({
  ScheduleBuilderFields: ({
    value,
    onChange,
    errorMessage,
  }: {
    value: string
    onChange: (value: string) => void
    required?: boolean
    errorMessage?: string
  }) => (
    <div data-testid="schedule-builder-fields">
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-testid="interval-input"
        placeholder="Enter interval"
      />
      {errorMessage && <span data-testid="interval-error">{errorMessage}</span>}
    </div>
  ),
}))

async function submitTriggerForm() {
  await submitForm()
}

function expectAuthorizedServiceAccountsOptionalForDraft() {
  expect(screen.getByLabelText(/^Authorized service accounts/i)).toBeInTheDocument()
  expect(
    screen.queryByText((_content, element) => {
      if (element?.tagName !== 'LABEL') {
        return false
      }
      const text = element.textContent ?? ''
      return text.includes('Authorized service accounts') && text.includes('*')
    })
  ).not.toBeInTheDocument()
}

describe('TriggerStepForm Component', () => {
  const mockOnSubmit = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([TriggerTypeEnum.WEBHOOK_TRIGGER, TriggerTypeEnum.EDA_TRIGGER])(
    'uses the builder project for the service account picker in a %s trigger',
    (triggerType) => {
      const projectId = 'workflow-project'
      renderWithHeader(<TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType }} projectId={projectId} />)

      expect(vi.mocked(ServiceAccountSelect).mock.lastCall?.[0].projectId).toBe(projectId)
    }
  )

  describe('Manual Trigger', () => {
    it('renders manual trigger form by default', () => {
      renderWithHeader(<TriggerStepForm onSubmit={mockOnSubmit} />)

      expect(screen.queryByLabelText('Trigger type')).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Requires Approval')).not.toBeInTheDocument()
    })

    it('renders with initial manual trigger data', () => {
      const initialData = {
        triggerType: 'manual',
      }

      renderWithHeader(<TriggerStepForm onSubmit={mockOnSubmit} initialData={initialData} />)

      expect(screen.queryByLabelText('Trigger type')).not.toBeInTheDocument()
    })
  })

  describe('Manual Trigger — inputSchema validation', () => {
    it('rejects invalid JSON in input schema', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.MANUAL_TRIGGER, inputSchema: 'not valid json' }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(screen.getByText('Invalid JSON — check syntax')).toBeInTheDocument()
      })
      expect(mockOnSubmit).not.toHaveBeenCalled()
    })

    it('rejects input schema that is not a JSON object', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.MANUAL_TRIGGER, inputSchema: '"just a string"' }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(screen.getByText('Input schema must be a JSON object')).toBeInTheDocument()
      })
      expect(mockOnSubmit).not.toHaveBeenCalled()
    })

    it('submits successfully with valid JSON object in input schema', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.MANUAL_TRIGGER, inputSchema: '{"type": "object"}' }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.MANUAL_TRIGGER,
            inputSchema: '{"type": "object"}',
          })
        )
      })
    })

    it('submits successfully with empty input schema', async () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.MANUAL_TRIGGER }} />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalled()
      })
    })
  })

  describe('Scheduled Trigger', () => {
    it('shows schedule options when scheduled trigger is selected', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.SCHEDULED }} />
      )

      const toggle = screen.getByRole('button', { name: 'Schedule expression' })
      expect(toggle).toBeInTheDocument()
      expect(toggle).toHaveTextContent('Visual schedule builder')
    })

    it('shows interval picker for interval schedule type', () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'interval' }}
        />
      )

      expect(screen.getByTestId('schedule-builder-fields')).toBeInTheDocument()
    })

    it('toggles cron input when schedule type changes', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'interval' }}
        />
      )

      expect(screen.queryByLabelText('Cron expression')).not.toBeInTheDocument()

      const toggle = screen.getByRole('button', { name: 'Schedule expression' })
      await user.click(toggle)
      await user.click(screen.getByRole('option', { name: 'Custom cron expression' }))

      expect(screen.getByLabelText('Cron expression')).toBeInTheDocument()
      expect(screen.queryByTestId('schedule-builder-fields')).not.toBeInTheDocument()

      await user.click(toggle)
      await user.click(screen.getByRole('option', { name: 'Visual schedule builder' }))
      expect(screen.queryByLabelText('Cron expression')).not.toBeInTheDocument()

      await user.click(toggle)
      await user.click(screen.getByRole('option', { name: 'Custom cron expression' }))

      expect(screen.getByLabelText('Cron expression')).toBeInTheDocument()
    })

    it('shows cron input for cron schedule type', () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'cron' }}
        />
      )

      expect(screen.getByLabelText('Cron expression')).toBeInTheDocument()
      expect(screen.queryByTestId('schedule-builder-fields')).not.toBeInTheDocument()
    })

    it('shows cron input with initial value', () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'cron', cron: '0 9 * * *' }}
        />
      )

      expect(screen.getByLabelText('Cron expression')).toHaveValue('0 9 * * *')
    })

    it('has no accessibility violations for cron schedule type', async () => {
      const { container } = renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'cron', cron: '0 9 * * *' }}
        />
      )
      // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to
      // a panel ID that may not exist in the DOM when only the active tab is rendered
      const results = await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })
      expect(results).toHaveNoViolations()
    })

    it('renders with initial scheduled trigger data', () => {
      const initialData = {
        triggerType: TriggerTypeEnum.SCHEDULED,
        scheduleType: 'interval',
        interval: 'R/2024-01-01T10:00:00Z/P1D',
      }

      renderWithHeader(<TriggerStepForm onSubmit={mockOnSubmit} initialData={initialData} />)

      expect(screen.getByRole('button', { name: 'Schedule expression' })).toHaveTextContent('Visual schedule builder')
      expect(screen.getByTestId('interval-input')).toHaveValue('R/2024-01-01T10:00:00Z/P1D')
    })

    it('seeds a default interval so save can submit without waiting for the builder effect', async () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.SCHEDULED }} />
      )

      const intervalValue = screen.getByTestId('interval-input').getAttribute('value') ?? ''
      expect(intervalValue.startsWith('R')).toBe(true)

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.SCHEDULED,
            scheduleType: 'interval',
            interval: intervalValue,
          })
        )
      })
    })

    it('blocks submit when cron expression is empty', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.SCHEDULED, scheduleType: 'cron' }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(screen.getByText('Cron expression is required')).toBeInTheDocument()
      })
      expect(mockOnSubmit).not.toHaveBeenCalled()
    })
  })

  describe('Form State', () => {
    it('does not show approval checkbox when scheduled trigger is selected', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.SCHEDULED }} />
      )

      expect(screen.queryByLabelText('Requires Approval')).not.toBeInTheDocument()
    })
  })

  describe('Webhook Trigger', () => {
    it('shows webhook path field when webhook trigger is selected', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      expect(screen.getByLabelText('Webhook path')).toBeInTheDocument()
    })

    it('auto-generates a valid webhook path for new triggers', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      const pathInput = screen.getByLabelText('Webhook path')
      const value = (pathInput as HTMLInputElement).value
      expect(value).toBeTruthy()
      expect(isValidWebhookPath(value)).toBe(true)
    })

    it('does not auto-generate a path when one is already provided', () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER, webhookPath: 'my-custom-path' }}
        />
      )

      expect(screen.getByLabelText('Webhook path')).toHaveValue('my-custom-path')
    })

    it('shows URL display with base URL', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      expect(screen.getByLabelText('Webhook URL')).toBeInTheDocument()
    })

    it('shows JSON schema editor when switching to advanced mode', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      expect(screen.queryByRole('textbox', { name: 'JSON schema validation editor' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Advanced' }))
      expect(screen.getByRole('textbox', { name: 'JSON schema validation editor' })).toBeInTheDocument()
    })

    it('submits webhook trigger with normalized path', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
            authorizedServiceAccountIds: ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
          }}
        />
      )

      const pathInput = screen.getByLabelText('Webhook path')
      await user.clear(pathInput)
      await user.type(pathInput, '/Jira-Updates')
      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
            webhookPath: 'jira-updates',
          })
        )
      })
    })

    it('submits form with empty webhook path (permissive schema)', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
            authorizedServiceAccountIds: ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
          }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalled()
      })
    })

    it('rejects invalid webhook path characters', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      const pathInput = screen.getByLabelText('Webhook path')
      await user.clear(pathInput)
      await user.type(pathInput, 'invalid path!@#')
      await submitTriggerForm()

      await waitFor(() => {
        expect(
          screen.getByText(
            'Path must start and end with a letter or number, and contain only lowercase letters, numbers, hyphens, and underscores'
          )
        ).toBeInTheDocument()
      })
      expect(mockOnSubmit).not.toHaveBeenCalled()
    })

    it('does not show schedule fields when webhook trigger is selected', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      expect(screen.queryByLabelText('Schedule expression')).not.toBeInTheDocument()
      expect(screen.queryByTestId('schedule-builder-fields')).not.toBeInTheDocument()
    })

    it('does not mark authorized service accounts as required for draft saves', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )

      expectAuthorizedServiceAccountsOptionalForDraft()
    })

    it('allows saving a draft trigger with no authorized service accounts selected', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER, authorizedServiceAccountIds: [] }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
            authorizedServiceAccountIds: [],
          })
        )
      })
      expect(screen.queryByText('At least one authorized service account is required')).not.toBeInTheDocument()
    })

    it('renders with initial webhook trigger data', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER,
            webhookPath: 'existing-path',
            inputSchema: '{"type": "object"}',
          }}
        />
      )

      expect(screen.getByLabelText('Webhook path')).toHaveValue('existing-path')
      await user.click(screen.getByRole('button', { name: 'Advanced' }))
      expect(screen.getByRole('textbox', { name: 'JSON schema validation editor' })).toHaveValue('{"type": "object"}')
    })

    it('has no accessibility violations', async () => {
      const { container } = renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.WEBHOOK_TRIGGER }} />
      )
      // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to
      // a panel ID that may not exist in the DOM when only the active tab is rendered
      const results = await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })
      expect(results).toHaveNoViolations()
    })
  })

  describe('EDA Trigger', () => {
    it('shows webhook path field when EDA trigger is selected', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )

      expect(screen.getByLabelText('Webhook path')).toBeInTheDocument()
      expect(screen.queryByLabelText('Schedule expression')).not.toBeInTheDocument()
    })

    it('shows EDA activation alert with rulebook and job template guidance', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )

      expect(screen.getByText('EDA activation')).toBeInTheDocument()
      expect(screen.getByText(/configure a rulebook activation to run a job template/i)).toBeInTheDocument()
      expect(screen.getByText(/playbook sends the event payload to this endpoint/i)).toBeInTheDocument()
    })

    it('auto-generates a valid webhook path for new EDA triggers', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )

      const pathInput = screen.getByLabelText('Webhook path')
      const value = (pathInput as HTMLInputElement).value
      expect(value).toBeTruthy()
      expect(isValidWebhookPath(value)).toBe(true)
    })

    it('submits EDA trigger with normalized path', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.EDA_TRIGGER,
            authorizedServiceAccountIds: ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
          }}
        />
      )

      const pathInput = screen.getByLabelText('Webhook path')
      await user.clear(pathInput)
      await user.type(pathInput, '/EDA-Events')
      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.EDA_TRIGGER,
            webhookPath: 'eda-events',
          })
        )
      })
    })

    it('submits form with empty webhook path (permissive schema)', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.EDA_TRIGGER,
            authorizedServiceAccountIds: ['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'],
          }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalled()
      })
    })

    it('does not mark authorized service accounts as required for draft saves', () => {
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )

      expectAuthorizedServiceAccountsOptionalForDraft()
    })

    it('allows saving a draft trigger with no authorized service accounts selected', async () => {
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER, authorizedServiceAccountIds: [] }}
        />
      )

      await submitTriggerForm()

      await waitFor(() => {
        expect(mockOnSubmit).toHaveBeenCalledWith(
          expect.objectContaining({
            triggerType: TriggerTypeEnum.EDA_TRIGGER,
            authorizedServiceAccountIds: [],
          })
        )
      })
      expect(screen.queryByText('At least one authorized service account is required')).not.toBeInTheDocument()
    })

    it('renders with initial EDA trigger data', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm
          onSubmit={mockOnSubmit}
          initialData={{
            triggerType: TriggerTypeEnum.EDA_TRIGGER,
            webhookPath: 'existing-eda-path',
            inputSchema: '{"type": "object"}',
          }}
        />
      )

      expect(screen.getByLabelText('Webhook path')).toHaveValue('existing-eda-path')
      await user.click(screen.getByRole('button', { name: 'Advanced' }))
      expect(screen.getByRole('textbox', { name: 'JSON schema validation editor' })).toHaveValue('{"type": "object"}')
    })

    it('has no accessibility violations', async () => {
      const { container } = renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )
      // Exclude aria-valid-attr-value: PF6 Tabs renders aria-controls pointing to
      // a panel ID that may not exist in the DOM when only the active tab is rendered
      const results = await axe(container, { rules: { 'aria-valid-attr-value': { enabled: false } } })
      expect(results).toHaveNoViolations()
    })

    it('describes the EDA integration flow in the endpoint URL help', async () => {
      const user = userEvent.setup()
      renderWithHeader(
        <TriggerStepForm onSubmit={mockOnSubmit} initialData={{ triggerType: TriggerTypeEnum.EDA_TRIGGER }} />
      )

      await user.click(screen.getByRole('button', { name: 'Endpoint URL help' }))

      const helpDialog = screen.getByRole('dialog', { name: 'Endpoint URL help' })
      expect(within(helpDialog).getByText(/rulebook activation runs a job template/i)).toBeInTheDocument()
      expect(within(helpDialog).getByText(/playbook sends a POST request with the event payload/i)).toBeInTheDocument()
      expect(within(helpDialog).queryByText(/rulebook to send a POST/i)).not.toBeInTheDocument()
    })
  })
})
