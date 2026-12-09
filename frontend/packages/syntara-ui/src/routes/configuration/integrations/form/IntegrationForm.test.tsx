import { IntegrationTypeEnum } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { type Mock, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'vitest-axe'

import { AppRoute } from '../../../../app/AppRoute'
import { integrationsClient } from '../../../../client'
import { FormFieldError } from '../../../../components/FormFieldError'
import { AlertProvider } from '../../../../providers/alerts/AlertProvider'
import type { DocKey } from '../../../../utils/docs/types'

import { IntegrationForm } from './IntegrationForm'

const useDocLinkMock = vi.fn((key: DocKey) => `https://docs.example/${key}`)

vi.mock('../../../../utils/docs/useDocLink', () => ({
  useDocLink: (key: DocKey) => useDocLinkMock(key),
}))

vi.mock('../useProjectAssignmentSync', () => ({
  useProjectAssignmentSync: () => ({
    syncAssignments: vi.fn().mockResolvedValue({ added: [], removed: [], errors: [] }),
  }),
}))

vi.mock('../../../../client', () => ({
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
  integrationsClient: {
    useMutation: vi.fn(() => ({
      mutate: vi.fn(),
      mutateAsync: vi.fn().mockResolvedValue({ id: 'new-id' }),
      isPending: false,
      isError: false,
    })),
  },
  credentialsClient: {
    useQuery: vi.fn((_method: string, path: string) => ({
      data:
        path === '/credential_types' ? { resources: [{ id: 'type-mtls', name: 'mTLS Client Identity' }] } : undefined,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })),
  },
}))

vi.mock('../../../../components/SynLink', () => ({
  SynLink: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}))

vi.mock('../../../access/useAllProjects', () => {
  const projectsMock = vi.fn(() => ({ projects: [], isLoading: false, error: null, refetch: vi.fn() }))
  return { useAllProjects: projectsMock, useSelectableProjects: projectsMock }
})

vi.mock('../../../builder/components/useAllCredentials', () => ({
  useAllCredentials: () => ({
    credentials: [{ id: 'cred-mtls', credential_type_id: 'type-mtls' }],
    isLoading: false,
  }),
}))

const { mockUseOpenShiftIntegrationExists } = vi.hoisted(() => ({
  mockUseOpenShiftIntegrationExists: vi.fn(() => ({
    exists: false,
    isLoading: false,
    isError: false,
    isUnavailable: false,
    refetch: vi.fn(),
  })),
}))

vi.mock('./useOpenShiftIntegrationExists', () => ({
  useOpenShiftIntegrationExists: () =>
    mockUseOpenShiftIntegrationExists() as ReturnType<
      typeof import('./useOpenShiftIntegrationExists').useOpenShiftIntegrationExists
    >,
  fetchOpenShiftIntegrationExists: vi.fn().mockResolvedValue(false),
  OPENSHIFT_INTEGRATION_EXISTS_QUERY_KEY: ['openshift-integration-exists'],
}))

vi.mock('../../../builder/components/CredentialSelector', () => ({
  CredentialSelector: ({
    label,
    fieldId,
    onChange,
    compatibleTypeNames,
    hint,
    errorMessage,
  }: {
    label?: string
    fieldId?: string
    onChange?: (id: string | undefined) => void
    compatibleTypeNames?: string[]
    hint?: string
    errorMessage?: string
  }) => (
    <div data-testid="credential-selector" aria-label={label}>
      <input id={fieldId} aria-label={label} />
      <button data-testid="select-credential" onClick={() => onChange?.('cred-123')}>
        Select credential
      </button>
      <button data-testid="clear-credential" onClick={() => onChange?.(undefined)}>
        Clear credential
      </button>
      {compatibleTypeNames?.includes('mTLS Client Identity') && (
        <button type="button" onClick={() => onChange?.('cred-mtls')}>
          Select client identity
        </button>
      )}
      {errorMessage ? <FormFieldError message={errorMessage} /> : hint}
    </div>
  ),
}))

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AlertProvider>{children}</AlertProvider>
  </QueryClientProvider>
)

function advanceToStep2(user: ReturnType<typeof userEvent.setup>) {
  return async () => {
    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))
  }
}

type MutationCallbacks = {
  onSuccess?: (result: unknown) => void
  onError?: (error: unknown) => void
}

function mockMutations(discoverMutate?: Mock, createMutate?: Mock) {
  const discoverFn = discoverMutate ?? vi.fn()
  const createFn = createMutate ?? vi.fn()
  const createAsyncFn = vi.fn().mockResolvedValue({ id: 'new-id', name: 'Test' })
  vi.mocked(integrationsClient.useMutation).mockImplementation((_method: string, path: string) => {
    if (path === '/integrations/discover') {
      return { mutate: discoverFn, mutateAsync: discoverFn, isPending: false, isError: false } as never
    }
    return { mutate: createFn, mutateAsync: createAsyncFn, isPending: false, isError: false } as never
  })
  return { discoverMutate: discoverFn, createMutate: createFn, createAsyncMutate: createAsyncFn }
}

describe('IntegrationForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseOpenShiftIntegrationExists.mockReturnValue({
      exists: false,
      isLoading: false,
      isError: false,
      isUnavailable: false,
      refetch: vi.fn(),
    })
  })

  it('uses configureIntegration documentation key', () => {
    render(<IntegrationForm />, { wrapper })

    expect(useDocLinkMock).toHaveBeenCalledWith('configureIntegration')
    expect(screen.getByRole('link', { name: /documentation/i })).toHaveAttribute(
      'href',
      'https://docs.example/configureIntegration'
    )
  })

  it('renders the wizard with three steps in navigation', () => {
    render(<IntegrationForm />, { wrapper })

    const nav = screen.getByRole('navigation', { name: /wizard/i })
    expect(nav).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Integration details/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Connection credential/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Enable tools/i })).toBeInTheDocument()
  })

  it('shows step 1 fields by default', () => {
    render(<IntegrationForm />, { wrapper })

    expect(screen.getByText('MCP Server')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /name/i })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /description/i })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /api url/i })).toBeInTheDocument()
  })

  it('shows MCP Server as selected integration type', () => {
    render(<IntegrationForm />, { wrapper })

    expect(screen.getByText('MCP Server')).toBeInTheDocument()
  })

  it('shows a Next button and Cancel link on step 1', () => {
    render(<IntegrationForm />, { wrapper })

    expect(screen.getByRole('button', { name: 'Next' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      AppRoute.Configuration.Integrations.Root
    )
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
  })

  it('validates required fields before advancing to step 2', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByText('Server name / ID is required')).toBeInTheDocument()
    expect(screen.getByText('API URL is required')).toBeInTheDocument()
  })

  it('advances to step 2 when required fields are filled', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByText(/credential is used to discover/i)).toBeInTheDocument()
    expect(screen.getByTestId('credential-selector')).toBeInTheDocument()
  })

  it('shows Back button on step 2', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument()
  })

  it('renders the page header with breadcrumbs', () => {
    render(<IntegrationForm />, { wrapper })

    expect(screen.getByRole('heading', { name: 'Configure integration' })).toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: /breadcrumb/i })).toBeInTheDocument()
  })

  it('allows users to fill out all form fields', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    const nameInput = screen.getByRole('textbox', { name: /name/i })
    const descriptionInput = screen.getByRole('textbox', { name: /description/i })
    const baseUrlInput = screen.getByRole('textbox', { name: /api url/i })

    await user.type(nameInput, 'My MCP Server')
    await user.type(descriptionInput, 'A test integration')
    await user.type(baseUrlInput, 'http://localhost:8765/mcp')

    expect(nameInput).toHaveValue('My MCP Server')
    expect(descriptionInput).toHaveValue('A test integration')
    expect(baseUrlInput).toHaveValue('http://localhost:8765/mcp')
  })

  it('does not advance when API URL is invalid', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'not-a-url')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByText(/must be a valid url/i)).toBeInTheDocument()
    expect(screen.queryByText(/credential is used to discover/i)).not.toBeInTheDocument()
  })

  it('does not advance when MCP URL is non-loopback HTTP without allow_http', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://remote-server.example.com:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.queryByText(/credential is used to discover/i)).not.toBeInTheDocument()
    expect(screen.getByText('Must be an HTTPS URL')).toBeInTheDocument()
  })

  it('allows loopback HTTP URLs for MCP without allow_http (localhost exemption)', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByText(/credential is used to discover/i)).toBeInTheDocument()
  })

  it('links cancel to the integrations list', () => {
    render(<IntegrationForm />, { wrapper })

    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'href',
      AppRoute.Configuration.Integrations.Root
    )
  })

  it('navigates back to step 1 when Back is clicked on step 2', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByText(/credential is used to discover/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Back' }))

    expect(screen.getByRole('textbox', { name: /name/i })).toBeInTheDocument()
  })

  it('shows Save button on the final step', async () => {
    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByTestId('select-credential'))
    await user.click(screen.getByRole('button', { name: 'Next' }))

    expect(screen.getByRole('button', { name: 'Save integration' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
  })

  it('calls createIntegration on Save with form data', async () => {
    const mockMutateAsync = vi.fn().mockResolvedValue({ id: 'new-id', name: 'Test' })
    vi.mocked(integrationsClient.useMutation).mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: mockMutateAsync,
      isPending: false,
      isError: false,
    })

    const user = userEvent.setup()
    render(<IntegrationForm />, { wrapper })

    await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
    await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByTestId('select-credential'))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Save integration' }))

    await waitFor(() => {
      expect(mockMutateAsync).toHaveBeenCalled()
    })
  })

  describe('Step 2 credential requirement', () => {
    it('enables Next button on step 2 for MCP when no credential is selected', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()

      expect(screen.getByRole('button', { name: 'Next' })).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('enables Next button on step 2 after selecting a credential', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))

      expect(screen.getByRole('button', { name: 'Next' })).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('can navigate backwards from step 2 to step 1 without credential', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByRole('button', { name: 'Back' }))

      expect(screen.getByRole('textbox', { name: /name/i })).toBeInTheDocument()
    })

    it('can navigate backwards from step 3 to step 2', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Back' }))

      expect(screen.getByText(/credential is used to discover/i)).toBeInTheDocument()
    })
  })

  describe('Ansible Automation Platform wizard flow', () => {
    async function selectAnsibleAutomationPlatform(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByText('MCP Server'))
      await user.click(screen.getByText('Ansible Automation Platform'))
    }

    async function advanceAapToStep2(user: ReturnType<typeof userEvent.setup>) {
      await selectAnsibleAutomationPlatform(user)
      await user.type(screen.getByRole('textbox', { name: /name/i }), 'My Ansible Automation Platform')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'https://aap.example.com')
      await user.click(screen.getByRole('button', { name: 'Next' }))
    }

    it('shows Ansible Automation Platform as a selectable type option', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByText('MCP Server'))

      expect(screen.getByText('Ansible Automation Platform')).toBeInTheDocument()
    })

    it('shows API URL field after selecting Ansible Automation Platform', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await selectAnsibleAutomationPlatform(user)

      expect(screen.getByRole('textbox', { name: /api url/i })).toBeInTheDocument()
    })

    it('resets fields when switching from MCP to Ansible Automation Platform', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
      await selectAnsibleAutomationPlatform(user)

      expect(screen.getByRole('textbox', { name: /api url/i })).toHaveValue('')
    })

    it('advances to step 2 with valid Ansible Automation Platform fields', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceAapToStep2(user)

      expect(screen.getByText(/verify that the Ansible Automation Platform is reachable/i)).toBeInTheDocument()
    })

    it('shows Save button on step 2 (no step 3)', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceAapToStep2(user)
      await user.click(screen.getByTestId('select-credential'))

      expect(screen.getByRole('button', { name: 'Save integration' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
    })

    it('calls createIntegration with Ansible Automation Platform configuration on Save', async () => {
      const { createAsyncMutate } = mockMutations()

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceAapToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(createAsyncMutate).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              integration_type: IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
              configuration: expect.objectContaining({
                integration_type: 'ansible_automation_platform',
                base_url: 'https://aap.example.com',
              }) as Record<string, unknown>,
              discovered_tools: null,
            }) as Record<string, unknown>,
          })
        )
      })
    })

    it('disables Save button on step 2 when no credential is selected', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceAapToStep2(user)

      expect(screen.getByRole('button', { name: 'Save integration' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('shows validation error alert when saving with cleared fields', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceAapToStep2(user)
      await user.click(screen.getByTestId('select-credential'))

      await user.click(screen.getByRole('button', { name: 'Back' }))
      const nameInput = screen.getByRole('textbox', { name: /name/i })
      const aapUrlInput = screen.getByRole('textbox', { name: /api url/i })
      await user.clear(nameInput)
      await user.clear(aapUrlInput)

      await user.click(screen.getByRole('button', { name: /Connection credential/i }))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(screen.getByText('Unable to save integration')).toBeInTheDocument()
      })
    })
  })

  describe('Kafka wizard flow', () => {
    async function selectKafka(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByText('MCP Server'))
      await user.click(screen.getByRole('option', { name: 'Kafka' }))
    }

    async function advanceKafkaToStep2(user: ReturnType<typeof userEvent.setup>) {
      await selectKafka(user)
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Production Kafka')
      await user.type(screen.getByRole('textbox', { name: 'Bootstrap servers' }), 'broker.example.com:9093')
      await user.click(screen.getByRole('button', { name: 'Next' }))
    }

    it('keeps the plaintext warning and clears step-one errors as fields are corrected', async () => {
      const user = userEvent.setup()
      const { container } = render(<IntegrationForm />, { wrapper })
      await selectKafka(user)
      await user.click(screen.getByRole('button', { name: 'Security protocol' }))
      await user.click(screen.getByRole('option', { name: /^PLAINTEXT/ }))
      await user.click(screen.getByRole('button', { name: 'Next' }))

      const checkbox = screen.getByRole('checkbox', { name: 'Allow unencrypted, unauthenticated connections' })
      expect(checkbox).toBeRequired()
      expect(checkbox).toBeInvalid()
      expect(checkbox).toHaveAccessibleDescription(/Confirm that unencrypted connections are allowed/)
      expect(checkbox).toHaveAccessibleDescription(/Anyone with network access may read or modify traffic/)
      expect(screen.getByText('Server name / ID is required')).toBeInTheDocument()
      expect(screen.getByText('At least one bootstrap server is required')).toBeInTheDocument()
      expect(await axe(container)).toHaveNoViolations()

      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Production Kafka')
      await waitFor(() => expect(screen.queryByText('Server name / ID is required')).not.toBeInTheDocument())
      await user.type(screen.getByRole('textbox', { name: 'Bootstrap servers' }), 'broker.example.com:9092')
      await waitFor(() =>
        expect(screen.queryByText('At least one bootstrap server is required')).not.toBeInTheDocument()
      )
      checkbox.focus()
      await user.keyboard('[Space]')
      await waitFor(() => expect(checkbox).toBeValid())
      expect(checkbox).toBeChecked()
      expect(screen.queryByText('Confirm that unencrypted connections are allowed')).not.toBeInTheDocument()
      expect(checkbox).toHaveAccessibleDescription(/Anyone with network access may read or modify traffic/)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('credential-selector')).toBeInTheDocument()
    })

    it('saves the broker list from the credential step', async () => {
      const { createAsyncMutate } = mockMutations()
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceKafkaToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(createAsyncMutate).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              integration_type: IntegrationTypeEnum.KAFKA,
              configuration: expect.objectContaining({
                integration_type: 'kafka',
                bootstrap_servers: ['broker.example.com:9093'],
                sasl_mechanism: 'SCRAM-SHA-256',
                allow_http: false,
              }) as Record<string, unknown>,
            }) as Record<string, unknown>,
          })
        )
      })
    })

    it('offers a client identity with SSL and saves the selected health check credential', async () => {
      const user = userEvent.setup()
      const { createAsyncMutate } = mockMutations()
      render(<IntegrationForm />, { wrapper })
      await selectKafka(user)
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Production Kafka')
      await user.type(screen.getByRole('textbox', { name: 'Bootstrap servers' }), 'broker.example.com:9093')
      await user.click(screen.getByRole('button', { name: 'Security protocol' }))
      await user.click(screen.getByRole('option', { name: 'SSL — TLS with optional client identity' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByRole('heading', { name: 'Health check credential' })).toBeVisible()
      const credential = within(screen.getByTestId('credential-selector'))
      expect(credential.getByText('TLS mode: Server-only TLS')).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Select client identity' }))
      expect(credential.getByText('TLS mode: Mutual TLS')).toBeVisible()
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => expect(createAsyncMutate).toHaveBeenCalledOnce())
      const request = createAsyncMutate.mock.calls[0]?.[0] as unknown
      expect(request).toHaveProperty('body.management_credential_id', 'cred-mtls')
      expect(request).toHaveProperty('body.configuration.security_protocol', 'SSL')
    })

    it('shows how to enable TLS verification and blocks testing and saving with a client identity', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })
      await selectKafka(user)
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Production Kafka')
      await user.type(screen.getByRole('textbox', { name: 'Bootstrap servers' }), 'broker.example.com:9093')
      await user.click(screen.getByRole('button', { name: 'Security protocol' }))
      await user.click(screen.getByRole('option', { name: 'SSL — TLS with optional client identity' }))
      await user.click(screen.getByRole('button', { name: 'Security' }))
      await user.click(screen.getByRole('checkbox', { name: 'Disable TLS certificate verification' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Select client identity' }))

      expect(
        within(screen.getByTestId('credential-selector')).getByText(
          'Go back to Integration details, open Security, and clear Disable TLS certificate verification to use an mTLS Client Identity.'
        )
      ).toBeVisible()
      expect(screen.getByRole('button', { name: 'Test connection' })).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('button', { name: 'Save integration' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('shows a validation alert when bootstrap servers are cleared before save', async () => {
      mockMutations()
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceKafkaToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.clear(screen.getByRole('textbox', { name: 'Bootstrap servers' }))
      await user.click(screen.getByRole('button', { name: 'Health check credential' }))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(screen.getByText('Unable to save integration')).toBeInTheDocument()
        expect(screen.getByText('At least one bootstrap server is required')).toBeInTheDocument()
      })
    })
  })


  describe('Execution plane infrastructure singleton', () => {
    it('clears an EP selection when an openshift integration appears', async () => {
      const user = userEvent.setup()
      const { rerender } = render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'MCP Server' }))
      await user.click(screen.getByRole('option', { name: /Execution plane infrastructure/i }))
      expect(screen.getByRole('textbox', { name: /connection name/i })).toBeInTheDocument()

      mockUseOpenShiftIntegrationExists.mockReturnValue({
        exists: true,
        isLoading: false,
        isError: false,
        isUnavailable: true,
        refetch: vi.fn(),
      })
      rerender(<IntegrationForm />)

      await waitFor(() => {
        expect(screen.queryByRole('textbox', { name: /connection name/i })).not.toBeInTheDocument()
      })
      expect(screen.getByRole('button', { name: 'MCP Server' })).toBeInTheDocument()
    })

    it('requires a CA certificate before leaving integration details', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'MCP Server' }))
      await user.click(screen.getByRole('option', { name: /Execution plane infrastructure/i }))

      const certificate = screen.getByRole('textbox', { name: /ca certificate/i })
      expect(certificate).toBeRequired()
      expect(screen.queryByText('Security')).not.toBeInTheDocument()

      await user.type(screen.getByRole('textbox', { name: /connection name/i }), 'ocp-prod')
      await user.click(screen.getByRole('textbox', { name: /api endpoint/i }))
      await user.paste('https://api.cluster.example.com:6443')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(await screen.findByText('CA certificate is required')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Authentication' })).not.toBeInTheDocument()

      await user.click(certificate)
      await user.paste('-----BEGIN CERTIFICATE-----\nMIIB')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(await screen.findByRole('heading', { name: 'Authentication' })).toBeInTheDocument()
    })
  })


  describe('Test connection (discover)', () => {
    it('calls discover endpoint when Test connection is clicked with a credential', async () => {
      const { discoverMutate } = mockMutations()
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      expect(discoverMutate).toHaveBeenCalledOnce()
      const [reqArg] = discoverMutate.mock.calls[0] as [Record<string, unknown>]
      expect(reqArg.body).toMatchObject({
        integration_type: 'mcp_server',
        credential_id: 'cred-123',
      })
    })

    it('shows success alert when discover returns tools', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_tools: [
            { name: 'tool1', description: 'Tool 1' },
            { name: 'tool2', description: 'Tool 2' },
          ],
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection tested')).toBeInTheDocument()
        expect(screen.getByText('Successfully connected. Discovered 2 tools.')).toBeInTheDocument()
      })
    })

    it('shows failure alert when discover returns success: false', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: false,
          error: 'Connection refused: unable to reach MCP server',
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection failed')).toBeInTheDocument()
        expect(screen.getByText('Connection refused: unable to reach MCP server')).toBeInTheDocument()
      })
    })

    it('shows error alert when discover request fails', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onError?.(new Error('Network error'))
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection test failed')).toBeInTheDocument()
      })
    })

    it('discovered tools appear on step 3 after successful test', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_tools: [
            { name: 'get_repo', description: 'Get repository details' },
            { name: 'create_pr', description: 'Create a pull request' },
          ],
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection tested')).toBeInTheDocument()
      })

      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByText('get_repo')).toBeInTheDocument()
      expect(screen.getByText('create_pr')).toBeInTheDocument()
    })

    it('enables test connection for MCP when no credential is selected', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()

      expect(screen.getByRole('button', { name: 'Test connection' })).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('calls discover for MCP without credential', async () => {
      const { discoverMutate } = mockMutations()
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceToStep2(user)()
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      expect(discoverMutate).toHaveBeenCalledOnce()
      const [reqArg] = discoverMutate.mock.calls[0] as [Record<string, unknown>]
      expect(reqArg.body).toMatchObject({
        integration_type: 'mcp_server',
      })
    })
  })

  it('has no accessibility violations', async () => {
    const { container } = render(<IntegrationForm />, { wrapper })
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })

  describe('LLM Provider wizard flow', () => {
    async function selectLLMProvider(user: ReturnType<typeof userEvent.setup>) {
      const typeToggle = screen.getByText('MCP Server')
      await user.click(typeToggle)
      await user.click(screen.getByRole('option', { name: 'LLM Provider' }))
    }

    async function advanceLLMToStep2(user: ReturnType<typeof userEvent.setup>) {
      await selectLLMProvider(user)
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Test LLM')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'https://api.example.com')
      await user.click(screen.getByRole('button', { name: 'Next' }))
    }

    it('shows LLM Provider option in integration type selector', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByText('MCP Server'))

      expect(screen.getByRole('option', { name: 'LLM Provider' })).toBeInTheDocument()
    })

    it('shows provider hint and name fields after selecting LLM Provider', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await selectLLMProvider(user)

      expect(screen.getByText('Red Hat AI')).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Name' })).toBeInTheDocument()
    })

    it('step 3 shows Enable models for LLM provider', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_models: [{ id: 'm1', name: 'model-1', description: 'A model' }],
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceLLMToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection tested')).toBeInTheDocument()
      })

      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByText('model-1')).toBeInTheDocument()
    })

    it('test connection returns discovered_models for LLM providers', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_models: [
            { id: 'm1', name: 'model-1', description: 'First' },
            { id: 'm2', name: 'model-2', description: 'Second' },
          ],
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceLLMToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Successfully connected. Discovered 2 models.')).toBeInTheDocument()
      })
    })

    it('changing credential clears test result', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_models: [{ id: 'm1', name: 'model-1', description: 'A model' }],
        })
      })
      mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceLLMToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection tested')).toBeInTheDocument()
      })

      await user.click(screen.getByTestId('clear-credential'))

      expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('calls createIntegration with discovered models on Save for LLM', async () => {
      const discoverMutate = vi.fn()
      discoverMutate.mockImplementation((_body: unknown, callbacks: MutationCallbacks) => {
        callbacks.onSuccess?.({
          success: true,
          discovered_models: [
            { id: 'm1', name: 'model-1', description: 'First' },
            { id: 'm2', name: 'model-2', description: 'Second' },
          ],
        })
      })
      const { createAsyncMutate } = mockMutations(discoverMutate)

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await advanceLLMToStep2(user)
      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Test connection' }))

      await waitFor(() => {
        expect(screen.getByText('Connection tested')).toBeInTheDocument()
      })

      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(createAsyncMutate).toHaveBeenCalledWith(
          expect.objectContaining({
            body: expect.objectContaining({
              integration_type: IntegrationTypeEnum.LLM_PROVIDER,
              discovered_models: expect.arrayContaining([
                expect.objectContaining({ model_id: 'm1', name: 'model-1', enabled: true }),
              ]) as unknown[],
            }) as Record<string, unknown>,
          })
        )
      })
    })

    it('MCP server flow still works unchanged (regression)', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByText(/credential is used to discover/i)).toBeInTheDocument()
    })

    it('LLM Provider disables Next on step 2 without credential', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByText('MCP Server'))
      await user.click(screen.getByRole('option', { name: 'LLM Provider' }))
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Test LLM')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'https://api.example.com')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByText(/credential is used to verify/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('aria-disabled', 'true')
    })

    it('LLM Provider disables test connection without credential', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.click(screen.getByText('MCP Server'))
      await user.click(screen.getByRole('option', { name: 'LLM Provider' }))
      await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Test LLM')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'https://api.example.com')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      expect(screen.getByRole('button', { name: 'Test connection' })).toHaveAttribute('aria-disabled', 'true')
    })
  })

  describe('Validation error alert on save', () => {
    it('shows validation error alert with name error when saving MCP form with cleared name', async () => {
      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      await user.click(screen.getByTestId('select-credential'))
      await user.click(screen.getByRole('button', { name: 'Next' }))

      await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.click(screen.getByRole('button', { name: 'Back' }))

      const nameInput = screen.getByRole('textbox', { name: /name/i })
      await user.clear(nameInput)
      const urlInput = screen.getByRole('textbox', { name: /api url/i })
      await user.clear(urlInput)

      await user.click(screen.getByRole('button', { name: /Enable tools/i }))
      await user.click(screen.getByRole('button', { name: 'Save integration' }))

      await waitFor(() => {
        expect(screen.getByText('Unable to save integration')).toBeInTheDocument()
      })
    })
  })

  describe('Test connection disabled during testing', () => {
    it('disables test connection and step navigation when testing is in progress', async () => {
      vi.mocked(integrationsClient.useMutation).mockImplementation((_method: string, path: string) => {
        if (path === '/integrations/discover') {
          return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: true, isError: false } as never
        }
        return {
          mutate: vi.fn(),
          mutateAsync: vi.fn().mockResolvedValue({ id: 'new-id' }),
          isPending: false,
          isError: false,
        } as never
      })

      const user = userEvent.setup()
      render(<IntegrationForm />, { wrapper })

      await user.type(screen.getByRole('textbox', { name: /name/i }), 'Test MCP')
      await user.type(screen.getByRole('textbox', { name: /api url/i }), 'http://localhost:8765/mcp')
      await user.click(screen.getByRole('button', { name: 'Next' }))

      await user.click(screen.getByTestId('select-credential'))

      expect(screen.getByRole('button', { name: /test connection/i })).toHaveAttribute('aria-disabled', 'true')
    })
  })
})
