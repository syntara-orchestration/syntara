import type { Tool } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { render, screen, within, act, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import { credentialsClient, integrationsClient } from '../../../client'
import { AlertProvider } from '../../../providers/alerts/AlertProvider'
import { formatDateTime } from '../../../utils/dateUtils'

import { IntegrationDetail } from './IntegrationDetail'
import type { IntegrationRead } from './integrationTypes'

vi.mock('../../../client', () => ({
  integrationsClient: {
    useQuery: vi.fn(),
    useMutation: vi.fn(),
  },
  credentialsClient: {
    useQuery: vi.fn(),
  },
}))

const mockUseAllIntegrationTools = vi.fn()

vi.mock('./useAllIntegrationTools', () => ({
  useAllIntegrationTools: (...args: unknown[]) =>
    mockUseAllIntegrationTools(...args) as ReturnType<typeof import('./useAllIntegrationTools').useAllIntegrationTools>,
}))

const mockUseItemSelection = vi.fn()

vi.mock('./useItemSelection', () => ({
  useItemSelection: (...args: unknown[]) =>
    mockUseItemSelection(...args) as ReturnType<typeof import('./useItemSelection').useItemSelection>,
}))

const mockUseIntegrationModelsState = vi.fn()

const OPENSHIFT_CA_CERTIFICATE = '-----BEGIN CERTIFICATE-----\n...'

vi.mock('./useIntegrationModelsState', () => ({
  useIntegrationModelsState: (...args: unknown[]) =>
    mockUseIntegrationModelsState(...args) as ReturnType<
      typeof import('./useIntegrationModelsState').useIntegrationModelsState
    >,
}))

const mockNavigate = vi.fn()

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual('@tanstack/react-router')
  const { mockCreateLink } = await import('../../../test/setup')
  return {
    ...actual,
    Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
      <a href={String(to)} {...rest}>
        {children}
      </a>
    ),
    createLink: mockCreateLink,
    useNavigate: () => mockNavigate,
    useParams: vi.fn(() => ({ integrationId: 'int-1' })),
    useRouterState: (opts?: { select?: (s: { location: { pathname: string; searchStr: string } }) => unknown }) => {
      const state = { location: { pathname: '/configuration/integrations/int-1', searchStr: '' } }
      return opts?.select ? opts.select(state) : state
    },
  }
})

const capturedModelsTabProps: Record<string, unknown> = {}
const capturedResourcesTabProps: Record<string, unknown> = {}

vi.mock('./IntegrationModelsTab', () => ({
  IntegrationModelsTab: (props: Record<string, unknown>) => {
    Object.assign(capturedModelsTabProps, props)
    return <div data-testid="models-tab-content">Models tab content</div>
  },
}))

vi.mock('./IntegrationResourcesTab', () => ({
  IntegrationResourcesTab: (props: Record<string, unknown>) => {
    Object.assign(capturedResourcesTabProps, props)
    return <div data-testid="resources-tab-content">Resources tab content</div>
  },
}))

let mockActiveTab = 'details'

vi.mock('../../../hooks/useUrlTab', () => ({
  useUrlTab: (): [string, (tab: string) => void] => [mockActiveTab, vi.fn()],
}))

const mockRegisterDirtyCheck: ReturnType<typeof vi.fn<(opts: Record<string, unknown>) => () => void>> = vi.fn(
  () => () => {}
)

vi.mock('../../../app/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({
    requestNavigation: vi.fn(),
    registerSaveHandler: vi.fn(),
    unregisterSaveHandler: vi.fn() as () => void,
    registerDirtyCheck: mockRegisterDirtyCheck,
  }),
}))

const mockPermissions = {
  canCreate: true,
  canUpdate: true,
  canDelete: true,
  isLoading: false,
  tooltips: {
    create: 'No create permission',
    update: 'No update permission',
    enable: 'No enable permission',
    validate: 'No validate permission',
    delete: 'No delete permission',
  },
}

vi.mock('./useIntegrationPermissions', () => ({
  useIntegrationPermissions: () => mockPermissions,
}))

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AlertProvider>{children}</AlertProvider>
  </QueryClientProvider>
)

const mockIntegration: IntegrationRead = {
  id: 'int-1',
  name: 'My MCP Server',
  description: 'A production integration',
  integration_type: 'mcp_server',
  enabled: true,
  validation_status: 'available',
  scope: 'global',
  configuration: {
    integration_type: 'mcp_server',
    base_url: 'https://mcp.example.com',
    allow_http: false,
    insecure_skip_tls_verify: false,
    ca_certificate: null,
  },
  management_credential_id: 'cred-1',
  last_validated_at: '2026-01-01T00:00:00Z',
  validation_error: null,
  refresh_status: 'available',
  last_refreshed_at: '2026-01-01T00:00:00Z',
  refresh_error: null,
  enabled_tool_count: 2,
  total_tool_count: 2,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  created_by: { id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', name: 'user-1', type: 'user' },
  labels: {},
}

describe('IntegrationDetail', () => {
  const mockMutate = vi.fn()
  const mockRefetch = vi.fn().mockResolvedValue({ data: mockIntegration })

  function setupDefaultMocks(overrides?: {
    integration?: Partial<IntegrationRead>
    isPending?: boolean
    isError?: boolean
    credentialName?: string
    credentialEnabled?: boolean
    credentialType?: string
  }) {
    const integration = overrides?.integration ? { ...mockIntegration, ...overrides.integration } : mockIntegration

    vi.mocked(integrationsClient.useQuery).mockReturnValue({
      data: overrides?.isError ? undefined : integration,
      isPending: overrides?.isPending ?? false,
      isError: overrides?.isError ?? false,
      error: overrides?.isError ? new Error('Load failed') : null,
      refetch: mockRefetch,
    })

    const credential = integration.management_credential_id
      ? {
          name: overrides?.credentialName ?? 'Test Credential',
          id: integration.management_credential_id,
          enabled: overrides?.credentialEnabled ?? true,
          credential_type_id: 'type-1',
        }
      : undefined
    const credentialTypes = overrides?.credentialType ? [{ id: 'type-1', name: overrides.credentialType }] : []
    vi.mocked(credentialsClient.useQuery).mockImplementation((_method, path) => ({
      data: path === '/credential_types' ? { resources: credentialTypes } : credential,
      isPending: false,
      isError: false,
      error: null,
    }))

    const baseMutationResult = {
      isPending: false,
      isIdle: true,
      isSuccess: false,
      isError: false,
      error: null,
      data: null,
      reset: vi.fn(),
      failureCount: 0,
      failureReason: null,
      context: undefined,
      submittedAt: 0,
      variables: undefined,
      status: 'idle',
      isPaused: false,
    }

    vi.mocked(integrationsClient.useMutation).mockImplementation((_method, path) => {
      if (path === '/integrations/{integration_id}/tools/bulk_update') {
        return { ...baseMutationResult, mutate: vi.fn(), mutateAsync: vi.fn().mockResolvedValue({}) } as never
      }
      return { ...baseMutationResult, mutate: mockMutate, mutateAsync: vi.fn().mockResolvedValue({}) } as never
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setupDefaultMocks()
    mockActiveTab = 'details'
    Object.assign(mockPermissions, {
      canCreate: true,
      canUpdate: true,
      canDelete: true,
      isLoading: false,
    })
    mockUseAllIntegrationTools.mockReturnValue({
      tools: [],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    mockUseItemSelection.mockReturnValue({
      enabledIds: new Set<string>(),
      enabledCount: 0,
      allSelected: false,
      isDirty: false,
      handleSelectAll: vi.fn(),
      handleSelectItem: vi.fn(),
      resetToServer: vi.fn(),
    })
    mockUseIntegrationModelsState.mockReturnValue({
      models: [],
      isLoading: false,
      error: null,
      refetchModels: vi.fn().mockResolvedValue(undefined),
      enabledModelIds: new Set<string>(),
      enabledCount: 0,
      allSelected: false,
      isDirty: false,
      isSaving: false,
      handleSave: vi.fn(),
      handleSelectAll: vi.fn(),
      defaultModelId: null,
      handleSelectWithDefaultClear: vi.fn(),
      handleSetDefault: vi.fn(),
      handleRemoveDefault: vi.fn(),
      resetSelectionToServer: vi.fn(),
      resetDefault: vi.fn(),
    })
  })

  describe('Details tab rendering', () => {
    it('shows the integration name as the page title', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('heading', { name: 'My MCP Server', level: 1 })).toBeInTheDocument()
    })

    it('shows server name, description, type, status, scope, URL, and resource count', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getAllByText('My MCP Server').length).toBeGreaterThanOrEqual(1)
      expect(screen.getByText('A production integration')).toBeInTheDocument()
      expect(screen.getByText('MCP Server')).toBeInTheDocument()
      expect(screen.getByText('Global')).toBeInTheDocument()
      expect(screen.getByText('https://mcp.example.com')).toBeInTheDocument()
      expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1)
    })

    it('shows credential name as a link when credential is assigned', () => {
      render(<IntegrationDetail />, { wrapper })

      const credLink = screen.getByRole('link', { name: 'Test Credential' })
      expect(credLink).toBeInTheDocument()
    })

    it('shows None when no credential is assigned', () => {
      setupDefaultMocks({ integration: { management_credential_id: null } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('None')).toBeInTheDocument()
    })

    it('navigates to credential detail when credential link is clicked', () => {
      render(<IntegrationDetail />, { wrapper })

      const credLink = screen.getByRole('link', { name: 'Test Credential' })
      expect(credLink).toHaveAttribute('href', '/configuration/credentials/cred-1')
    })

    it('shows credential disabled warning when credential is disabled', () => {
      setupDefaultMocks({ credentialEnabled: false })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Credential disabled')).toBeInTheDocument()
    })

    it('does not show credential disabled warning when credential is enabled', () => {
      setupDefaultMocks({ credentialEnabled: true })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Credential disabled')).not.toBeInTheDocument()
    })

    it('does not show credential disabled warning when no credential is assigned', () => {
      setupDefaultMocks({ integration: { management_credential_id: null } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Credential disabled')).not.toBeInTheDocument()
    })

    it('shows dash for URL when none is set', () => {
      setupDefaultMocks({
        integration: { configuration: { integration_type: 'mcp_server', base_url: '' } },
      })
      render(<IntegrationDetail />, { wrapper })

      const dashes = screen.getAllByText('—')
      expect(dashes.length).toBeGreaterThanOrEqual(1)
    })

    it('maps integration type to human-readable label', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('MCP Server')).toBeInTheDocument()
      expect(screen.queryByText('mcp_server')).not.toBeInTheDocument()
    })

    it('shows last checked timestamp', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Last checked')).toBeInTheDocument()
      expect(screen.getByText(formatDateTime(mockIntegration.last_validated_at))).toBeInTheDocument()
    })

    it('shows dash for last checked when never validated', () => {
      setupDefaultMocks({ integration: { last_validated_at: null } })
      render(<IntegrationDetail />, { wrapper })

      // Term and description elements pair up positionally in the description list,
      // so scope the dash assertion to the definition aligned with "Last checked".
      const terms = screen.getAllByRole('term')
      const definitions = screen.getAllByRole('definition')
      const index = terms.findIndex((term) => term.textContent === 'Last checked')
      expect(index).toBeGreaterThanOrEqual(0)
      expect(within(definitions[index]).getByText(formatDateTime(null))).toBeInTheDocument()
    })

    it('shows scope as Global for global integrations', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Global')).toBeInTheDocument()
    })

    it('shows scope as Project for project integrations', () => {
      setupDefaultMocks({ integration: { scope: 'project' } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Project')).toBeInTheDocument()
    })

    it('lists assigned project labels for project-scoped integrations', () => {
      vi.mocked(integrationsClient.useQuery).mockImplementation(
        (_method, path) =>
          (path === '/integrations/{integration_id}/projects'
            ? {
                data: {
                  resources: [
                    { project_id: 'p1', project_name: 'Project Alpha' },
                    { project_id: 'p2', project_name: 'Project Beta' },
                  ],
                },
                isPending: false,
                isError: false,
                error: null,
                refetch: vi.fn(),
              }
            : {
                data: { ...mockIntegration, scope: 'project' },
                isPending: false,
                isError: false,
                error: null,
                refetch: mockRefetch,
              }) as never
      )

      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Assigned projects')).toBeInTheDocument()
      expect(screen.getByText('Project Alpha')).toBeInTheDocument()
      expect(screen.getByText('Project Beta')).toBeInTheDocument()
    })

    it('shows a loading skeleton while assigned projects are fetched', () => {
      vi.mocked(integrationsClient.useQuery).mockImplementation(
        (_method, path) =>
          (path === '/integrations/{integration_id}/projects'
            ? { data: undefined, isPending: true, isError: false, error: null, refetch: vi.fn() }
            : {
                data: { ...mockIntegration, scope: 'project' },
                isPending: false,
                isError: false,
                error: null,
                refetch: mockRefetch,
              }) as never
      )

      render(<IntegrationDetail />, { wrapper })

      // While the projects query is pending, the label renders but no project chips appear yet.
      expect(screen.getByText('Assigned projects')).toBeInTheDocument()
      expect(screen.queryByText('Project Alpha')).not.toBeInTheDocument()
    })

    it('shows a dash when a project-scoped integration has no assigned projects', () => {
      vi.mocked(integrationsClient.useQuery).mockImplementation(
        (_method, path) =>
          (path === '/integrations/{integration_id}/projects'
            ? { data: { resources: [] }, isPending: false, isError: false, error: null, refetch: vi.fn() }
            : {
                data: { ...mockIntegration, scope: 'project' },
                isPending: false,
                isError: false,
                error: null,
                refetch: mockRefetch,
              }) as never
      )

      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Assigned projects')).toBeInTheDocument()
      const dashes = screen.getAllByText('—')
      expect(dashes.length).toBeGreaterThanOrEqual(1)
    })

    it('shows enabled resource count from tools data', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getAllByText('2').length).toBeGreaterThanOrEqual(1)
    })
  })

  describe('Tab structure', () => {
    it('shows two tabs: Details and Enabled resources', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('tab', { name: 'Details' })).toBeInTheDocument()
      expect(screen.getByRole('tab', { name: /Enabled resources/ })).toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Connection credential' })).not.toBeInTheDocument()
    })

    it('shows enabled resource count badge on the resources tab', () => {
      render(<IntegrationDetail />, { wrapper })

      const resourcesTab = screen.getByRole('tab', { name: /Enabled resources/ })
      expect(within(resourcesTab).getByText('2')).toBeInTheDocument()
    })
  })

  describe('Toolbar', () => {
    it('shows enabled/disabled toggle switch', () => {
      render(<IntegrationDetail />, { wrapper })

      const toggle = screen.getByLabelText(/toggle my mcp server/i)
      expect(toggle).toBeInTheDocument()
      expect(toggle).toBeChecked()
    })

    it('shows disabled label when integration is disabled', () => {
      setupDefaultMocks({ integration: { enabled: false } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Disabled')).toBeInTheDocument()
    })

    it('shows Edit integration as a primary link to the edit route', () => {
      render(<IntegrationDetail />, { wrapper })

      const editLink = screen.getByRole('link', { name: 'Edit integration' })
      expect(editLink).toHaveClass('pf-m-primary')
      expect(editLink).toHaveAttribute('href', '/configuration/integrations/int-1/edit')
    })

    it('shows kebab menu', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('button', { name: 'Integration actions' })).toBeInTheDocument()
    })

    it('hides the enable switch for OpenShift integrations', () => {
      setupDefaultMocks({
        integration: {
          name: 'OpenShift Cluster',
          integration_type: 'openshift',
          configuration: {
            integration_type: 'openshift',
            base_url: 'https://api.openshift.example.com',
            ca_certificate: OPENSHIFT_CA_CERTIFICATE,
          },
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    })
  })

  describe('Execution plane State field', () => {
    it('shows enabled state for OpenShift integrations with the same label and tooltip', async () => {
      setupDefaultMocks({
        integration: {
          name: 'OpenShift Cluster',
          integration_type: 'openshift',
          enabled: true,
          configuration: {
            integration_type: 'openshift',
            base_url: 'https://api.openshift.example.com',
            ca_certificate: OPENSHIFT_CA_CERTIFICATE,
          },
        },
      })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('State')).toBeInTheDocument()
      expect(screen.getByText('Enabled')).toBeInTheDocument()

      await user.hover(screen.getByText('Enabled'))
      expect(
        await screen.findByText(
          /Execution plane infrastructure must stay enabled so execution targets can use the cluster/
        )
      ).toBeInTheDocument()
    })

    it('shows Disabled when the OpenShift integration is disabled', () => {
      setupDefaultMocks({
        integration: {
          name: 'OpenShift Cluster',
          integration_type: 'openshift',
          enabled: false,
          configuration: {
            integration_type: 'openshift',
            base_url: 'https://api.openshift.example.com',
            ca_certificate: OPENSHIFT_CA_CERTIFICATE,
          },
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('State')).toBeInTheDocument()
      expect(screen.getByText('Disabled')).toBeInTheDocument()
    })

    it('does not show State for non-OpenShift integrations', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('State')).not.toBeInTheDocument()
    })
  })

  describe('Kebab menu', () => {
    it('shows Validate integration menu item', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      expect(await screen.findByRole('menuitem', { name: /validate integration/i })).toBeInTheDocument()
    })

    it('shows Delete integration menu item', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      expect(await screen.findByRole('menuitem', { name: /delete integration/i })).toBeInTheDocument()
    })

    it('hides Delete for execution plane infrastructure integrations', async () => {
      setupDefaultMocks({
        integration: {
          name: 'OpenShift Cluster',
          integration_type: 'openshift',
          configuration: {
            integration_type: 'openshift',
            base_url: 'https://api.openshift.example.com',
            ca_certificate: OPENSHIFT_CA_CERTIFICATE,
          },
        },
      })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      expect(await screen.findByRole('menuitem', { name: /validate integration/i })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: /delete integration/i })).not.toBeInTheDocument()
    })

    it.each([
      {
        name: 'LLM Provider',
        integration_type: 'llm_provider' as const,
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'openai' as const,
          base_url: 'https://api.openai.com/v1',
        },
      },
      {
        name: 'Ansible Automation Platform',
        integration_type: 'ansible_automation_platform' as const,
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'https://gateway.example.com',
        },
      },
    ])('shows Delete for $name integrations', async ({ name, integration_type, configuration }) => {
      setupDefaultMocks({
        integration: {
          name,
          integration_type,
          configuration,
        },
      })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      expect(await screen.findByRole('menuitem', { name: /delete integration/i })).toBeInTheDocument()
    })

    it('does not show Edit in kebab menu', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      expect(screen.queryByRole('menuitem', { name: /edit/i })).not.toBeInTheDocument()
    })

    it('opens validate dialog when Validate integration is clicked', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))
      await user.click(await screen.findByRole('menuitem', { name: /validate integration/i }))

      await waitFor(() => {
        expect(screen.getByText('Validate integration?')).toBeInTheDocument()
        expect(screen.getByText(/test the connection/i)).toBeInTheDocument()
      })
    })

    it('opens delete dialog with checkbox when Delete integration is clicked', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))
      await user.click(await screen.findByRole('menuitem', { name: /delete integration/i }))

      await waitFor(() => {
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByRole('heading', { name: /delete integration/i })).toBeInTheDocument()
        expect(within(dialog).getByRole('checkbox')).toBeInTheDocument()
        expect(within(dialog).getByText(/permanently deleted/i)).toBeInTheDocument()
      })
    })
  })

  describe('Toggle', () => {
    it('opens disable confirmation dialog when toggling enabled to disabled', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByLabelText(/toggle my mcp server/i))

      await waitFor(() => {
        expect(screen.getByText('Disable integration?')).toBeInTheDocument()
      })
    })

    it('calls PATCH directly when toggling disabled to enabled', async () => {
      setupDefaultMocks({ integration: { enabled: false } })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByLabelText(/toggle my mcp server/i))

      expect(mockMutate).toHaveBeenCalledWith(
        expect.objectContaining({
          body: { enabled: true },
        }),
        expect.any(Object)
      )
    })
  })

  describe('Loading and error states', () => {
    it('shows loading state while integration data loads', () => {
      setupDefaultMocks({ isPending: true })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('heading', { name: 'Integration' })).toBeInTheDocument()
    })

    it('shows error state when loading fails', () => {
      setupDefaultMocks({ isError: true })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getAllByText('Error loading integration').length).toBeGreaterThanOrEqual(1)
    })

    it('calls refetch when retry button is clicked in error state', async () => {
      const retryableError = Object.assign(new Error('Load failed'), { status: 500 })
      vi.mocked(integrationsClient.useQuery).mockReturnValue({
        data: undefined,
        isPending: false,
        isError: true,
        error: retryableError,
        refetch: mockRefetch,
      })
      vi.mocked(credentialsClient.useQuery).mockReturnValue({
        data: undefined,
        isPending: false,
        isError: false,
        error: null,
      })
      vi.mocked(integrationsClient.useMutation).mockReturnValue({
        mutate: mockMutate,
        isPending: false,
      })
      vi.mocked(integrationsClient.useMutation).mockReturnValue({
        mutateAsync: vi.fn().mockResolvedValue({}),
        mutate: vi.fn(),
        isPending: false,
      })
      mockRefetch.mockResolvedValue({ data: mockIntegration })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      const retryButton = screen.getByRole('button', { name: /retry/i })
      await user.click(retryButton)

      expect(mockRefetch).toHaveBeenCalled()
    })
  })

  describe('Unsaved changes guard', () => {
    it('registers a dirty check on mount', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(mockRegisterDirtyCheck).toHaveBeenCalledOnce()
      const opts = mockRegisterDirtyCheck.mock.lastCall?.[0]
      expect(opts).toBeDefined()
      expect(typeof opts!.check).toBe('function')
      expect(typeof opts!.saveAndExit).toBe('function')
      expect(typeof opts!.exitWithoutSaving).toBe('function')
      expect(opts!.title).toBe('Save resource changes?')
      expect(opts!.body).toBe('You have unsaved changes to enabled resources. Would you like to save before leaving?')
      expect(opts!.saveLabel).toBe('Save resources')
    })

    it('shows save button disabled on resources tab when no changes are made', () => {
      mockActiveTab = 'resources'
      mockUseAllIntegrationTools.mockReturnValue({
        tools: [{ id: 't1', name: 'tool-1', description: 'A tool', status: 'available' }],
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })
      render(<IntegrationDetail />, { wrapper })

      const saveButton = screen.getByRole('button', { name: 'Save tools' })
      expect(saveButton).toHaveAttribute('aria-disabled', 'true')
    })

    it('shows save button enabled on resources tab when changes are made', () => {
      mockActiveTab = 'resources'
      mockUseAllIntegrationTools.mockReturnValue({
        tools: [{ id: 't1', name: 'tool-1', description: 'A tool', status: 'available' }],
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })
      mockUseItemSelection.mockReturnValue({
        enabledIds: new Set(['t1']),
        enabledCount: 1,
        allSelected: false,
        isDirty: true,
        handleSelectAll: vi.fn(),
        handleSelectItem: vi.fn(),
        resetToServer: vi.fn(),
      })
      render(<IntegrationDetail />, { wrapper })

      const saveButton = screen.getByRole('button', { name: 'Save tools' })
      expect(saveButton).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('does not show save button on details tab', () => {
      mockActiveTab = 'details'
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByRole('button', { name: 'Save tools' })).not.toBeInTheDocument()
    })
  })

  describe('Resource save flow', () => {
    const mockTools = [
      { id: 't1', name: 'Tool 1' },
      { id: 't2', name: 'Tool 2' },
    ] as unknown as Tool[]

    let mockMutateAsync: ReturnType<typeof vi.fn>

    beforeEach(() => {
      mockActiveTab = 'resources'
      mockMutateAsync = vi.fn().mockResolvedValue({})

      mockUseAllIntegrationTools.mockReturnValue({
        tools: mockTools,
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      mockUseItemSelection.mockReturnValue({
        enabledIds: new Set(['t1']),
        enabledCount: 1,
        allSelected: false,
        isDirty: true,
        handleSelectAll: vi.fn(),
        handleSelectItem: vi.fn(),
        resetToServer: vi.fn(),
      })

      vi.mocked(integrationsClient.useMutation).mockImplementation(
        (_method, path) =>
          ({
            mutateAsync:
              path === '/integrations/{integration_id}/tools/bulk_update'
                ? mockMutateAsync
                : vi.fn().mockResolvedValue({}),
            mutate: vi.fn(),
            isPending: false,
            isIdle: true,
            isSuccess: false,
            isError: false,
            error: null,
            data: null,
            reset: vi.fn(),
            failureCount: 0,
            failureReason: null,
            context: undefined,
            submittedAt: 0,
            variables: undefined,
            status: 'idle',
            isPaused: false,
          }) as never
      )
    })

    it('calls updateTools with enabled and disabled tool IDs when save is clicked', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Save tools' }))

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledWith({
          params: { path: { integration_id: 'int-1' } },
          body: { tool_ids: ['t1'], enabled: true },
        })
      })
      expect(mockMutateAsync).toHaveBeenCalledWith({
        params: { path: { integration_id: 'int-1' } },
        body: { tool_ids: ['t2'], enabled: false },
      })
    })

    it('shows success alert after save completes', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Save tools' }))

      await waitFor(() => {
        expect(screen.getByText('Changes saved')).toBeInTheDocument()
      })
    })

    it('shows error alert when save fails', async () => {
      mockMutateAsync.mockRejectedValue(new Error('Network error'))
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Save tools' }))

      await waitFor(() => {
        expect(screen.getByText('Save failed')).toBeInTheDocument()
      })
    })
  })

  describe('Kafka', () => {
    const mockKafkaIntegration: IntegrationRead = {
      ...mockIntegration,
      id: 'int-kafka',
      name: 'Production Kafka',
      description: 'Kafka cluster used for event listeners',
      integration_type: 'kafka',
      configuration: {
        integration_type: 'kafka',
        bootstrap_servers: ['broker.example.com:9093', 'other.example.com:9092'],
        allow_http: false,
        insecure_skip_tls_verify: false,
        ca_certificate: null,
      },
      enabled_tool_count: 0,
      total_tool_count: 0,
    }

    it('shows bootstrap servers from configuration', () => {
      setupDefaultMocks({ integration: mockKafkaIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Bootstrap servers')).toBeInTheDocument()
      expect(screen.getByText('broker.example.com:9093, other.example.com:9092')).toBeInTheDocument()
    })

    it('shows Security section from configuration', () => {
      setupDefaultMocks({ integration: mockKafkaIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Security')).toBeInTheDocument()
      expect(screen.getByText('SASL_SSL')).toBeInTheDocument()
      expect(screen.queryByText('TLS mode')).not.toBeInTheDocument()
    })

    it.each([
      { credentialId: 'cred-1', credentialType: 'mTLS Client Identity', mode: 'Mutual TLS' },
      { credentialId: 'cred-1', credentialType: 'Kafka', mode: 'Server-only TLS' },
      { credentialId: null, credentialType: undefined, mode: 'Server-only TLS' },
      { credentialId: 'cred-1', credentialType: undefined, mode: undefined },
    ])(
      'shows TLS mode $mode for credential $credentialType ($credentialId)',
      async ({ credentialId, credentialType, mode }) => {
        setupDefaultMocks({
          integration: {
            ...mockKafkaIntegration,
            management_credential_id: credentialId,
            configuration: { ...mockKafkaIntegration.configuration, security_protocol: 'SSL' },
          },
          credentialType,
        })
        const { container } = render(<IntegrationDetail />, { wrapper })

        expect(screen.getByText('Health check credential')).toBeVisible()
        if (mode) {
          expect(screen.getByText('TLS mode')).toBeVisible()
          expect(screen.getByText(mode)).toBeVisible()
        } else {
          expect(screen.queryByText('TLS mode')).not.toBeInTheDocument()
        }
        expect(await axe(container)).toHaveNoViolations()
      }
    )
  })

  describe('Ansible Automation Platform', () => {
    const mockAapIntegration: IntegrationRead = {
      ...mockIntegration,
      id: 'int-2',
      name: 'My Ansible Automation Platform',
      description: 'Production AAP',
      integration_type: 'ansible_automation_platform',
      configuration: {
        integration_type: 'ansible_automation_platform',
        base_url: 'https://aap.example.com',
        allow_http: false,
        insecure_skip_tls_verify: false,
        ca_certificate: null,
      },
      enabled_tool_count: 0,
      total_tool_count: 0,
    }

    it('does not show Enabled resources tab for Ansible Automation Platform', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('tab', { name: 'Details' })).toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: /Enabled resources/ })).not.toBeInTheDocument()
    })

    it('shows Ansible Automation Platform type label', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Ansible Automation Platform')).toBeInTheDocument()
    })

    it('shows AAP URL', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('https://aap.example.com')).toBeInTheDocument()
    })

    it('shows Security section with field values', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Security')).toBeInTheDocument()
      expect(screen.getByText('HTTP connections')).toBeInTheDocument()
      expect(screen.getByText('HTTPS only')).toBeInTheDocument()
      expect(screen.getByText('TLS certificate verification')).toBeInTheDocument()
      expect(screen.queryByText(/TLS verification disabled/i)).not.toBeInTheDocument()
    })

    it('shows TLS warning when insecure_skip_tls_verify is true', () => {
      setupDefaultMocks({
        integration: {
          ...mockAapIntegration,
          configuration: {
            integration_type: 'ansible_automation_platform',
            base_url: 'https://aap.example.com',
            allow_http: false,
            insecure_skip_tls_verify: true,
            ca_certificate: null,
          },
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText(/TLS verification disabled/i)).toBeInTheDocument()
    })

    it('shows HTTP allowed warning when allow_http is true', () => {
      setupDefaultMocks({
        integration: {
          ...mockAapIntegration,
          configuration: {
            integration_type: 'ansible_automation_platform',
            base_url: 'https://aap.example.com',
            allow_http: true,
            insecure_skip_tls_verify: false,
            ca_certificate: null,
          },
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText(/HTTP allowed/i)).toBeInTheDocument()
    })

    it('does not show TLS warning when insecure_skip_tls_verify is false', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText(/TLS verification disabled/i)).not.toBeInTheDocument()
    })

    it('does not show enabled resources count for Ansible Automation Platform', () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Enabled resources')).not.toBeInTheDocument()
    })

    it('shows type-aware disable dialog copy for Ansible Automation Platform', async () => {
      setupDefaultMocks({ integration: mockAapIntegration })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByLabelText(/toggle my Ansible Automation Platform/i))

      await waitFor(() => {
        expect(screen.getByText(/connect to Ansible Automation Platform/i)).toBeInTheDocument()
      })
    })
  })

  describe('Dirty check callbacks', () => {
    it('check() reflects the current isDirty state', () => {
      mockUseItemSelection.mockReturnValue({
        enabledIds: new Set<string>(),
        enabledCount: 0,
        allSelected: false,
        isDirty: true,
        handleSelectAll: vi.fn(),
        handleSelectItem: vi.fn(),
        resetToServer: vi.fn(),
      })
      render(<IntegrationDetail />, { wrapper })

      const opts = mockRegisterDirtyCheck.mock.lastCall?.[0] as unknown as Record<string, unknown>
      expect((opts.check as () => boolean)()).toBe(true)
    })

    it('exitWithoutSaving() calls resetToServer', () => {
      const mockResetToServer = vi.fn()
      mockUseItemSelection.mockReturnValue({
        enabledIds: new Set<string>(),
        enabledCount: 0,
        allSelected: false,
        isDirty: false,
        handleSelectAll: vi.fn(),
        handleSelectItem: vi.fn(),
        resetToServer: mockResetToServer,
      })
      render(<IntegrationDetail />, { wrapper })

      const opts = mockRegisterDirtyCheck.mock.lastCall?.[0] as unknown as Record<string, unknown>
      ;(opts.exitWithoutSaving as () => void)()
      expect(mockResetToServer).toHaveBeenCalled()
    })

    it('saveAndExit() triggers the save mutation', async () => {
      const mockMutateAsync = vi.fn().mockResolvedValue({})
      vi.mocked(integrationsClient.useMutation).mockImplementation(
        (_method, path) =>
          ({
            mutateAsync:
              path === '/integrations/{integration_id}/tools/bulk_update'
                ? mockMutateAsync
                : vi.fn().mockResolvedValue({}),
            mutate: vi.fn(),
            isPending: false,
            isIdle: true,
            isSuccess: false,
            isError: false,
            error: null,
            data: null,
            reset: vi.fn(),
            failureCount: 0,
            failureReason: null,
            context: undefined,
            submittedAt: 0,
            variables: undefined,
            status: 'idle',
            isPaused: false,
          }) as never
      )

      mockUseAllIntegrationTools.mockReturnValue({
        tools: [{ id: 't1' }] as unknown as Tool[],
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })

      mockUseItemSelection.mockReturnValue({
        enabledIds: new Set(['t1']),
        enabledCount: 1,
        allSelected: false,
        isDirty: true,
        handleSelectAll: vi.fn(),
        handleSelectItem: vi.fn(),
        resetToServer: vi.fn(),
      })

      render(<IntegrationDetail />, { wrapper })

      const opts = mockRegisterDirtyCheck.mock.lastCall?.[0] as unknown as Record<string, unknown>
      let result: boolean | undefined
      await act(async () => {
        result = await (opts.saveAndExit as () => Promise<boolean>)()
      })
      expect(result).toBe(true)
      expect(mockMutateAsync).toHaveBeenCalledWith({
        params: { path: { integration_id: 'int-1' } },
        body: { tool_ids: ['t1'], enabled: true },
      })
    })
  })

  describe('Integration detail labels and display', () => {
    it('shows Name label for LLM provider instead of Server name', () => {
      const llmIntegration: IntegrationRead = {
        ...mockIntegration,
        integration_type: 'llm_provider',
        configuration: {
          integration_type: 'llm_provider',
          provider_hint: 'openai',
        },
      }
      setupDefaultMocks({ integration: llmIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Name')).toBeInTheDocument()
      expect(screen.queryByText('Server name / ID')).not.toBeInTheDocument()
    })
  })

  describe('Accessibility', () => {
    it('has no accessibility violations', async () => {
      const { container } = render(<IntegrationDetail />, { wrapper })

      let results: Awaited<ReturnType<typeof axe>>
      await act(async () => {
        results = await axe(container)
      })
      expect(results!).toHaveNoViolations()
    })
  })

  describe('LLM Provider', () => {
    const llmIntegration: IntegrationRead = {
      ...mockIntegration,
      integration_type: 'llm_provider',
      configuration: {
        integration_type: 'llm_provider',
        provider_hint: 'red_hat_ai',
        base_url: 'https://api.redhat-ai.example.com',
      },
      total_model_count: 5,
      enabled_model_count: 3,
      total_tool_count: 0,
      enabled_tool_count: 0,
    }

    it('shows Provider type row for LLM provider', () => {
      setupDefaultMocks({ integration: llmIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Provider type')).toBeInTheDocument()
      expect(screen.getByText('Red Hat AI')).toBeInTheDocument()
    })

    it('shows LLM Provider as integration type', () => {
      setupDefaultMocks({ integration: llmIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('LLM Provider')).toBeInTheDocument()
    })

    it('shows model count for enabled resources', () => {
      setupDefaultMocks({ integration: llmIntegration })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getAllByText('3').length).toBeGreaterThanOrEqual(1)
    })

    it('renders IntegrationModelsTab for LLM provider', async () => {
      setupDefaultMocks({ integration: llmIntegration })
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('tab', { name: /Enabled resources/ }))

      expect(screen.getByTestId('models-tab-content')).toBeInTheDocument()
    })

    it('renders IntegrationResourcesTab for MCP server (regression)', async () => {
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('tab', { name: /Enabled resources/ }))

      expect(screen.getByTestId('resources-tab-content')).toBeInTheDocument()
    })

    it('resources tab badge shows model count for LLM provider', () => {
      setupDefaultMocks({ integration: llmIntegration })
      render(<IntegrationDetail />, { wrapper })

      const resourcesTab = screen.getByRole('tab', { name: /Enabled resources/ })
      expect(within(resourcesTab).getByText('3')).toBeInTheDocument()
    })

    it('does not show Provider type row for MCP server', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Provider type')).not.toBeInTheDocument()
    })
  })

  describe('Permission gating', () => {
    it('disables Edit link when canUpdate is false', () => {
      mockPermissions.canUpdate = false
      render(<IntegrationDetail />, { wrapper })

      const editLink = screen.getByRole('link', { name: 'Edit integration' })
      expect(editLink).toHaveAttribute('aria-disabled', 'true')
    })

    it('disables toggle switch with correct label when canUpdate is false', () => {
      mockPermissions.canUpdate = false
      render(<IntegrationDetail />, { wrapper })

      const toggle = screen.getByRole('switch')
      expect(toggle).toBeDisabled()
      expect(toggle).toBeChecked()
    })

    it('disables validate kebab action when canUpdate is false', async () => {
      mockPermissions.canUpdate = false
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      const validateItem = await screen.findByRole('menuitem', { name: /Validate integration/i })
      expect(validateItem).toHaveAttribute('aria-disabled', 'true')
    })

    it('disables delete kebab action when canDelete is false', async () => {
      mockPermissions.canDelete = false
      const user = userEvent.setup()
      render(<IntegrationDetail />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Integration actions' }))

      const deleteItem = await screen.findByRole('menuitem', { name: /Delete integration/i })
      expect(deleteItem).toHaveAttribute('aria-disabled', 'true')
    })

    it('disables switch during permission loading', () => {
      mockPermissions.isLoading = true
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('switch')).toBeDisabled()
    })
  })

  describe('Early exit states', () => {
    it('renders nothing when activeTab is edit', () => {
      mockActiveTab = 'edit'
      const { container } = render(<IntegrationDetail />, { wrapper })

      expect(container).toBeEmptyDOMElement()
    })

    it('shows invalid integration error when integrationId is empty', () => {
      vi.mocked(useParams).mockReturnValue({ integrationId: '' })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Invalid integration')).toBeInTheDocument()
      expect(screen.getByText('No integration ID provided')).toBeInTheDocument()
    })

    it('renders nothing when integration has no id', () => {
      setupDefaultMocks({ integration: { id: undefined } as unknown as Partial<IntegrationRead> })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByRole('heading', { name: 'My MCP Server', level: 1 })).not.toBeInTheDocument()
      expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    })
  })

  describe('Edge case rendering', () => {
    it('defaults switch to checked when integration.enabled is undefined', () => {
      setupDefaultMocks({ integration: { enabled: undefined } })
      render(<IntegrationDetail />, { wrapper })

      const toggle = screen.getByRole('switch')
      expect(toggle).toBeChecked()
    })

    it('falls back to raw integration_type when no label mapping exists', () => {
      setupDefaultMocks({ integration: { integration_type: 'unknown_type' as never } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('unknown_type')).toBeInTheDocument()
    })

    it('renders with undefined validation_status', () => {
      setupDefaultMocks({ integration: { validation_status: undefined } })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('heading', { name: 'My MCP Server', level: 1 })).toBeInTheDocument()
    })

    it('does not show resource badge when total resource count is 0', () => {
      setupDefaultMocks({
        integration: {
          ...mockIntegration,
          total_tool_count: 0,
          enabled_tool_count: 0,
        },
      })
      render(<IntegrationDetail />, { wrapper })

      const resourcesTab = screen.getByRole('tab', { name: /Enabled resources/ })
      expect(within(resourcesTab).queryByText('0')).not.toBeInTheDocument()
    })

    it('renders Security section for MCP integration with security fields', () => {
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByText('Security')).toBeInTheDocument()
      expect(screen.getByText('HTTPS only')).toBeInTheDocument()
      expect(screen.queryByText(/TLS verification disabled/i)).not.toBeInTheDocument()
    })

    it('does not show Security section without configuration', () => {
      setupDefaultMocks({
        integration: {
          ...mockIntegration,
          integration_type: 'ansible_automation_platform',
          configuration: null as never,
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Security')).not.toBeInTheDocument()
    })

    it('does not show Security section without security fields in configuration', () => {
      setupDefaultMocks({
        integration: {
          ...mockIntegration,
          integration_type: 'ansible_automation_platform',
          configuration: {
            integration_type: 'ansible_automation_platform',
            base_url: 'https://aap.example.com',
          },
        },
      })
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByText('Security')).not.toBeInTheDocument()
    })
  })

  describe('onRefreshed callback', () => {
    it('refetches integration data when onRefreshed is called on resources tab', async () => {
      mockActiveTab = 'resources'
      mockRefetch.mockResolvedValue({ data: mockIntegration })
      render(<IntegrationDetail />, { wrapper })

      const onRefreshed = capturedResourcesTabProps.onRefreshed as () => Promise<unknown>
      expect(onRefreshed).toBeDefined()

      let result: unknown
      await act(async () => {
        result = await onRefreshed()
      })

      expect(mockRefetch).toHaveBeenCalled()
      expect(result).toEqual(mockIntegration)
    })

    it('invokes refetchTools wrapper on resources tab', async () => {
      const mockRefetchToolsFn = vi.fn().mockResolvedValue(undefined)
      mockUseAllIntegrationTools.mockReturnValue({
        tools: [],
        isLoading: false,
        error: null,
        refetch: mockRefetchToolsFn,
      })
      mockActiveTab = 'resources'
      mockRefetch.mockResolvedValue({ data: mockIntegration })
      render(<IntegrationDetail />, { wrapper })

      const refetchTools = capturedResourcesTabProps.refetchTools as () => Promise<unknown>
      expect(refetchTools).toBeDefined()

      await act(async () => {
        await refetchTools()
      })

      expect(mockRefetchToolsFn).toHaveBeenCalled()
    })
  })

  describe('LLM Provider resources tab footer', () => {
    const llmIntegration: IntegrationRead = {
      ...mockIntegration,
      integration_type: 'llm_provider',
      configuration: {
        integration_type: 'llm_provider',
        provider_hint: 'red_hat_ai',
        base_url: 'https://api.redhat-ai.example.com',
      },
      total_model_count: 5,
      enabled_model_count: 3,
      total_tool_count: 0,
      enabled_tool_count: 0,
    }

    it('shows Save model changes button on LLM resources tab when models exist', () => {
      setupDefaultMocks({ integration: llmIntegration })
      mockUseIntegrationModelsState.mockReturnValue({
        models: [{ id: 'm1', name: 'model-1' }],
        isLoading: false,
        error: null,
        refetchModels: vi.fn().mockResolvedValue(undefined),
        enabledModelIds: new Set<string>(['m1']),
        enabledCount: 1,
        allSelected: false,
        isDirty: false,
        isSaving: false,
        handleSave: vi.fn(),
        handleSelectAll: vi.fn(),
        defaultModelId: null,
        handleSelectWithDefaultClear: vi.fn(),
        handleSetDefault: vi.fn(),
        handleRemoveDefault: vi.fn(),
        resetSelectionToServer: vi.fn(),
        resetDefault: vi.fn(),
      })
      mockActiveTab = 'resources'
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('button', { name: 'Save models' })).toBeInTheDocument()
    })

    it('hides Save models footer on LLM resources tab when no models discovered', () => {
      setupDefaultMocks({ integration: llmIntegration })
      mockActiveTab = 'resources'
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByRole('button', { name: 'Save models' })).not.toBeInTheDocument()
    })

    it('shows Save tools button on MCP server resources tab when tools exist', () => {
      mockUseAllIntegrationTools.mockReturnValue({
        tools: [{ id: 't1', name: 'tool-1', description: 'A tool', status: 'available' }],
        isLoading: false,
        error: null,
        refetch: vi.fn(),
      })
      mockActiveTab = 'resources'
      render(<IntegrationDetail />, { wrapper })

      expect(screen.getByRole('button', { name: 'Save tools' })).toBeInTheDocument()
    })

    it('hides Save tools footer on MCP resources tab when no tools discovered', () => {
      mockActiveTab = 'resources'
      render(<IntegrationDetail />, { wrapper })

      expect(screen.queryByRole('button', { name: 'Save tools' })).not.toBeInTheDocument()
    })
  })
})
