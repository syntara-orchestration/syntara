import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import { credentialsClient } from '../../../../client'
import { AlertProvider } from '../../../../providers/alerts/AlertProvider'
import { regExpPrefixMatch } from '../../../../utils/escapeRegExp'
import { useSelectableProjects } from '../../../access/useAllProjects'
import type { Credential } from '../credentialConstants'

import { CredentialFormModal } from './CredentialFormModal'
import styles from './DynamicFieldRenderer.module.css'
import {
  asCredentialMutationResult,
  type CredentialTypeFixture,
  type CredentialTypesQueryMock,
  installCredentialTypesQueryMock,
  mockCredentialMutation,
  mockCredentialTypesQuery,
  mockCredentialTypesQueryLoading,
} from './credentialFormTestMocks'

vi.mock('../../../../client', () => ({
  credentialsClient: {
    useQuery: vi.fn(),
    useMutation: vi.fn(),
  },
}))

vi.mock('../../../access/useAllProjects', () => ({
  useSelectableProjects: vi.fn(),
}))

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AlertProvider>{children}</AlertProvider>
  </QueryClientProvider>
)

const certificateMarkers = '-----BEGIN CERTIFICATE-----\n\n-----END CERTIFICATE-----'
const certificate = '-----BEGIN CERTIFICATE-----\ncertificate-fixture\n-----END CERTIFICATE-----'
const privateKey = '-----BEGIN PRIVATE KEY-----\nkey-fixture\n-----END PRIVATE KEY-----'

const mockTypes: CredentialTypeFixture[] = [
  {
    id: 'type-1',
    name: 'HTTP Bearer Token',
    description: 'Bearer token authentication for HTTP APIs',
    inputs: {
      fields: [{ id: 'token', label: 'Token', type: 'string', secret: true, help_text: 'Bearer token value' }],
      required: ['token'],
    },
    injectors: {},
    managed: true,
  },
  {
    id: 'type-2',
    name: 'HTTP Basic Auth',
    description: 'Username and password',
    inputs: {
      fields: [
        { id: 'username', label: 'Username', type: 'string', secret: false },
        { id: 'password', label: 'Password', type: 'string', secret: true },
      ],
      required: ['username', 'password'],
    },
    injectors: {},
    managed: true,
  },
  {
    id: 'type-aap',
    name: 'Ansible Automation Platform',
    description: 'AAP API access',
    inputs: {
      fields: [
        { id: 'username', label: 'Username', type: 'string', secret: false },
        { id: 'password', label: 'Password', type: 'string', secret: true },
        { id: 'oauth_token', label: 'OAuth Token', type: 'string', secret: true },
      ],
      required: [],
      mutually_exclusive: [['oauth_token'], ['username', 'password']],
      mutually_exclusive_labels: ['OAuth2 Token', 'Basic Auth'],
      mutually_exclusive_help:
        'Basic Auth authenticates with username and password. OAuth2 Token uses a personal access token.',
      required_one_of: [['oauth_token'], ['username', 'password']],
      required_together: [['username', 'password']],
    },
    injectors: {},
    managed: true,
  },
  {
    id: 'type-kafka',
    name: 'Kafka',
    description: 'Kafka connection credential; SASL_SSL requires a username and password',
    inputs: {
      fields: [
        {
          id: 'username',
          label: 'Username',
          type: 'string',
          secret: false,
          help_text: 'Required for SASL_SSL. Leave blank for SSL or opted-in PLAINTEXT.',
        },
        {
          id: 'password',
          label: 'Password',
          type: 'string',
          secret: true,
          help_text: 'Required for SASL_SSL. Encrypted at rest. Omit for SSL or opted-in PLAINTEXT.',
        },
      ],
      required: [],
      required_together: [['username', 'password']],
    },
    injectors: {},
    managed: true,
  },
  {
    id: 'type-mtls',
    name: 'mTLS Client Identity',
    description: 'Lets a service prove its identity to an external system that requires mTLS.',
    inputs: {
      fields: [
        {
          id: 'client_certificate',
          label: 'Client certificate',
          type: 'string',
          multiline: true,
          default: certificateMarkers,
          help_text: 'Paste the certificate contents between the markers.',
        },
        {
          id: 'client_private_key',
          label: 'Private key',
          type: 'string',
          multiline: true,
          secret: true,
          help_text: 'Paste the complete PEM private key, including its BEGIN and END markers.',
        },
        {
          id: 'client_key_passphrase',
          label: 'Key passphrase',
          type: 'string',
          secret: true,
          min_length: 4,
          help_text: 'Enter a passphrase only if the private key is passphrase protected.',
        },
      ],
      required: ['client_certificate', 'client_private_key'],
    },
    injectors: {},
    managed: true,
  },
]

const mockProjects = [
  { id: 'proj-1', name: 'Project Alpha' },
  { id: 'proj-2', name: 'Project Beta' },
  { id: 'proj-3', name: 'Project Gamma' },
]

/** PatternFly SelectOption descriptions are included in the option accessible name. */
function credentialTypeOption(name: string) {
  return { name: regExpPrefixMatch(name) }
}

let typesQueryState: CredentialTypesQueryMock

const mockCredential = {
  id: 'cred-1',
  name: 'My Token',
  description: 'A test token',
  credential_type_id: 'type-1',
  inputs: { token: '$encrypted$' },
  enabled: true,
  labels: {},
  created_by: { id: '550e8400-e29b-41d4-a716-446655440001', name: 'user-1', type: 'user' },
  project_id: 'proj-1',
  created_at: '2026-03-01T00:00:00Z',
  updated_at: '2026-03-01T00:00:00Z',
} as const

describe('CredentialFormModal', () => {
  let mockMutate: ReturnType<typeof vi.fn>
  let detailCredential: Credential

  beforeEach(() => {
    vi.clearAllMocks()
    mockMutate = vi.fn()

    typesQueryState = mockCredentialTypesQuery(mockTypes)
    detailCredential = mockCredential
    installCredentialTypesQueryMock(
      () => typesQueryState,
      () => detailCredential
    )
    vi.mocked(credentialsClient.useMutation).mockReturnValue(
      asCredentialMutationResult(mockCredentialMutation(mockMutate))
    )
    const projectsMock = { projects: mockProjects, isLoading: false, error: null, refetch: vi.fn() }

    vi.mocked(useSelectableProjects).mockReturnValue(projectsMock)
  })

  it('has no accessibility violations in create mode', async () => {
    const { container } = render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    expect(await axe(container)).toHaveNoViolations()
  })

  it('has no accessibility violations in edit mode', async () => {
    const { container } = render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, {
      wrapper,
    })
    expect(await axe(container)).toHaveNoViolations()
  })

  it('renders create modal title when no credential provided', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    // Title and button both say "Create credential" — check the modal header specifically
    const dialog = screen.getByRole('dialog')
    expect(
      within(dialog).getByText('Create credential', { selector: '.pf-v6-c-modal-box__title-text' })
    ).toBeInTheDocument()
  })

  it('renders edit modal title when credential provided', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })
    expect(screen.getByText('Edit My Token')).toBeInTheDocument()
  })

  it('renders name and description fields', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    expect(screen.getByRole('textbox', { name: 'Credential name' })).toBeInTheDocument()
    expect(screen.getByLabelText('Credential description')).toBeInTheDocument()
  })

  it('uses a label help popover for credential type instead of an inline type list', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.queryByText(/For SSH connections to remote servers/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/For APIs using bearer token authentication/i)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'More info for Credential type' }))
    expect(await screen.findByText(/Choose how this credential authenticates\./)).toBeInTheDocument()
  })

  it('shows the selected credential type description as field helper text', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    expect(screen.getByText('Bearer token authentication for HTTP APIs')).toBeInTheDocument()
  })

  it('renders credential type dropdown with types', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    const typeToggle = screen.getByLabelText('Credential type')
    expect(typeToggle).toBeInTheDocument()
    // Auto-selects first type, shown in toggle
    expect(typeToggle).toHaveTextContent('HTTP Bearer Token')

    // Open dropdown to verify all options are listed
    await user.click(typeToggle)
    const listbox = screen.getByRole('listbox', { name: 'Credential type options' })
    expect(within(listbox).getByText('HTTP Bearer Token')).toBeInTheDocument()
    expect(within(listbox).getByText('HTTP Basic Auth')).toBeInTheDocument()
    expect(within(listbox).getByText('Bearer token authentication for HTTP APIs')).toBeInTheDocument()
  })

  it('portals the credential type menu outside the modal (avoids modal body scroll)', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    await user.click(screen.getByLabelText('Credential type'))

    const dialog = screen.getByRole('dialog')
    const listbox = screen.getByRole('listbox', { name: 'Credential type options' })
    expect(within(dialog).queryByRole('listbox', { name: 'Credential type options' })).not.toBeInTheDocument()
    expect(listbox).toBeInTheDocument()
  })

  it('closes the open select when scrolling outside the menu in the modal', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    await user.click(screen.getByLabelText('Credential type'))
    expect(screen.getByRole('listbox', { name: 'Credential type options' })).toBeInTheDocument()

    const dialog = screen.getByRole('dialog')
    act(() => {
      dialog.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true }))
    })

    await waitFor(() => {
      expect(screen.queryByRole('listbox', { name: 'Credential type options' })).not.toBeInTheDocument()
    })
  })

  it('shows dynamic fields when type is selected', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    // Auto-selects type-1 (HTTP Bearer Token) on mount, so Token field should be visible
    expect(screen.getByLabelText('Token', { selector: 'input' })).toBeInTheDocument()
  })

  it('shows multiple fields for multi-field type', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    // Open dropdown and select HTTP Basic Auth
    await user.click(screen.getByLabelText('Credential type'))
    await user.click(screen.getByRole('option', credentialTypeOption('HTTP Basic Auth')))

    expect(screen.getByLabelText('Username', { selector: 'input' })).toBeInTheDocument()
    expect(screen.getByLabelText('Password', { selector: 'input' })).toBeInTheDocument()
  })

  it('pre-fills fields in edit mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })

    expect(screen.getByDisplayValue('My Token')).toBeInTheDocument()
    expect(screen.getByDisplayValue('A test token')).toBeInTheDocument()
  })

  it('disables type dropdown in edit mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })

    const typeSelect = screen.getByLabelText('Credential type')
    expect(typeSelect).toBeDisabled()
  })

  it('shows create button in create mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })
    expect(screen.getByRole('button', { name: 'Create credential' })).toBeInTheDocument()
  })

  it('shows save button in edit mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })
    expect(screen.getByRole('button', { name: 'Save credential' })).toBeInTheDocument()
  })

  it('calls onClose when cancel is clicked', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<CredentialFormModal isOpen onClose={onClose} />, { wrapper })

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onClose).toHaveBeenCalledOnce()
  })

  it('validates required name field', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    expect(screen.getByText('Name is required')).toBeInTheDocument()
  })

  it('validates required dynamic token field after name is filled', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    await user.type(screen.getByLabelText('Credential name'), 'validation-test')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    expect(screen.getByText('Token is required')).toBeInTheDocument()
    expect(mockMutate).not.toHaveBeenCalled()
  })

  it('auto-selects first credential type in create mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    // PF6 Select shows the selected type name in the toggle
    expect(screen.getByLabelText('Credential type')).toHaveTextContent('HTTP Bearer Token')
  })

  it('shows loading placeholder when types are loading', () => {
    typesQueryState = mockCredentialTypesQueryLoading(mockTypes)

    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.getByText('Loading types...')).toBeInTheDocument()
  })

  it('shows error when types fail to load', () => {
    typesQueryState = mockCredentialTypesQuery(mockTypes, {
      data: undefined,
      isLoading: false,
      error: new Error('Network error'),
    })

    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.getByText('Failed to load credential types')).toBeInTheDocument()
  })

  it('does not reset the name when the parent passes a new credential object with the same id', async () => {
    const user = userEvent.setup({ delay: null })
    const initialCredential = { ...mockCredential }
    const { rerender } = render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={initialCredential} />, {
      wrapper,
    })

    await user.clear(screen.getByDisplayValue('My Token'))
    await user.type(screen.getByLabelText('Credential name'), 'Edited name')

    const refreshedCredential = { ...mockCredential, name: 'Server refreshed name' }
    rerender(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={refreshedCredential} />)

    expect(screen.getByDisplayValue('Edited name')).toBeInTheDocument()
  })

  it('submits create from the footer button click and Enter on the focused button', async () => {
    const user = userEvent.setup({ delay: null })
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    const submitButton = screen.getByRole('button', { name: 'Create credential' })
    expect(submitButton).toHaveAttribute('type', 'button')

    await user.type(screen.getByLabelText('Credential name'), 'New Token')
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'my-secret-token')
    submitButton.focus()
    await user.keyboard('{Enter}')

    await waitFor(() => expect(mockMutate).toHaveBeenCalled())
  })

  it('calls create mutation with correct data', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected, no need to re-select
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'my-secret-token')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    await waitFor(() => expect(mockMutate).toHaveBeenCalled())
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const callArgs = mockMutate.mock.calls[0][0]
    expect(callArgs).toHaveProperty('body.name', 'New Token')
    expect(callArgs).toHaveProperty('body.credential_type_id', 'type-1')
    expect(callArgs).toHaveProperty('body.project_id', 'proj-1')
  })

  it('does not render when isOpen is false', () => {
    render(<CredentialFormModal isOpen={false} onClose={vi.fn()} />, { wrapper })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('calls patch mutation in edit mode', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })

    await user.clear(screen.getByDisplayValue('My Token'))
    await user.type(screen.getByPlaceholderText('Enter credential name'), 'Updated Token')
    await user.click(screen.getByRole('button', { name: 'Save credential' }))

    await waitFor(() => expect(mockMutate).toHaveBeenCalled())
  })

  it('calls onSuccess callback after successful create', async () => {
    const onSuccess = vi.fn()
    const onClose = vi.fn()
    // Make mutate call onSuccess immediately
    mockMutate.mockImplementation((_args: unknown, callbacks: { onSuccess: () => void }) => {
      callbacks.onSuccess()
    })

    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={onClose} onSuccess={onSuccess} defaultProjectId="proj-1" />, {
      wrapper,
    })

    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'secret')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    await waitFor(() => expect(onSuccess).toHaveBeenCalled())
    expect(onClose).toHaveBeenCalled()
  })

  it('resets form when type changes in create mode', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    // First type (HTTP Bearer Token) is auto-selected
    expect(screen.getByLabelText('Token', { selector: 'input' })).toBeInTheDocument()

    // Change to second type via PF6 Select
    await user.click(screen.getByLabelText('Credential type'))
    await user.click(screen.getByRole('option', credentialTypeOption('HTTP Basic Auth')))
    expect(screen.getByLabelText('Username', { selector: 'input' })).toBeInTheDocument()
    expect(screen.getByLabelText('Password', { selector: 'input' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Token', { selector: 'input' })).not.toBeInTheDocument()
  })

  it('clears field errors when input changes', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    // Trigger validation error
    await user.click(screen.getByRole('button', { name: 'Create credential' }))
    expect(screen.getByText('Name is required')).toBeInTheDocument()

    // Type in name to clear error
    await user.type(screen.getByPlaceholderText('Enter credential name'), 'Test')
    expect(screen.queryByText('Name is required')).not.toBeInTheDocument()
  })

  it('pre-selects credential type when preSelectedTypeId is provided', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} preSelectedTypeId="type-1" />, { wrapper })

    const typeToggle = screen.getByLabelText('Credential type')
    expect(typeToggle).toHaveTextContent('HTTP Bearer Token')
    expect(typeToggle).toBeDisabled()
  })

  it('shows dynamic fields for pre-selected type', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} preSelectedTypeId="type-1" />, { wrapper })

    expect(screen.getByLabelText('Token', { selector: 'input' })).toBeInTheDocument()
  })

  it('renders project dropdown in create mode', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    const projectToggle = screen.getByRole('button', { name: 'Credential project' })
    expect(projectToggle).toBeInTheDocument()
    expect(projectToggle).toHaveTextContent('Select a project')

    // Open dropdown to verify all options are listed
    await user.click(projectToggle)
    expect(screen.getByRole('option', { name: 'Project Alpha' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Project Beta' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Project Gamma' })).toBeInTheDocument()
  })

  it('pre-selects project when defaultProjectId is provided', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    expect(screen.getByRole('button', { name: 'Credential project' })).toHaveTextContent('Project Alpha')
  })

  it('limits credential types and default selection when compatibleTypeNames is provided', async () => {
    const user = userEvent.setup()
    render(
      <CredentialFormModal
        isOpen
        onClose={vi.fn()}
        defaultProjectId="proj-1"
        compatibleTypeNames={['HTTP Bearer Token', 'HTTP Basic Auth']}
      />,
      { wrapper }
    )

    await waitFor(() => {
      expect(screen.getByLabelText('Token')).toBeInTheDocument()
    })

    await user.click(screen.getByLabelText('Credential type'))
    const listbox = screen.getByRole('listbox', { name: 'Credential type options' })
    expect(within(listbox).getByRole('option', credentialTypeOption('HTTP Bearer Token'))).toBeInTheDocument()
    expect(within(listbox).getByRole('option', credentialTypeOption('HTTP Basic Auth'))).toBeInTheDocument()
    expect(
      within(listbox).queryByRole('option', credentialTypeOption('Ansible Automation Platform'))
    ).not.toBeInTheDocument()
  })

  it('shows placeholder when no defaultProjectId is provided', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.getByLabelText('Credential project')).toHaveValue('')
    expect(screen.getByText('Select a project')).toBeInTheDocument()
  })

  it('validates project field is required in create mode', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'my-secret-token')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    expect(screen.getByText('Project is required')).toBeInTheDocument()
  })

  it('includes project_id from form in create payload', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'my-secret-token')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    await waitFor(() => expect(mockMutate).toHaveBeenCalled())
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const callArgs = mockMutate.mock.calls[0][0]
    expect(callArgs).toHaveProperty('body.project_id', 'proj-1')
  })

  it('allows user to change project in create mode', async () => {
    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

    await user.click(screen.getByRole('button', { name: 'Credential project' }))
    await user.click(screen.getByRole('option', { name: 'Project Beta' }))
    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'my-secret-token')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    await waitFor(() => expect(mockMutate).toHaveBeenCalled())
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const callArgs = mockMutate.mock.calls[0][0]
    expect(callArgs).toHaveProperty('body.project_id', 'proj-2')
  })

  it('disables project dropdown in edit mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })

    expect(screen.getByLabelText('Credential project')).toBeDisabled()
  })

  it('shows credential project in edit mode', () => {
    render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={mockCredential} />, { wrapper })

    expect(screen.getByRole('button', { name: 'Credential project' })).toHaveTextContent('Project Alpha')
  })

  it('shows loading state for projects', () => {
    const loadingMock = { projects: [], isLoading: true, error: null, refetch: vi.fn() }

    vi.mocked(useSelectableProjects).mockReturnValue(loadingMock)

    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.getByText('Loading projects...')).toBeInTheDocument()
    expect(screen.getByLabelText('Credential project')).toBeDisabled()
  })

  it('shows error when projects fail to load', () => {
    const errorMock = { projects: [], isLoading: false, error: new Error('Network error'), refetch: vi.fn() }

    vi.mocked(useSelectableProjects).mockReturnValue(errorMock)

    render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

    expect(screen.getByText('Failed to load projects')).toBeInTheDocument()
  })

  it('calls onCreated with the new credential ID on successful create', async () => {
    const onCreated = vi.fn()
    const onClose = vi.fn()
    mockMutate.mockImplementation((_args: unknown, callbacks: { onSuccess: (data: unknown) => void }) => {
      callbacks.onSuccess({ id: 'new-cred-123', name: 'New Token' })
    })

    const user = userEvent.setup()
    render(<CredentialFormModal isOpen onClose={onClose} onCreated={onCreated} defaultProjectId="proj-1" />, {
      wrapper,
    })

    await user.type(screen.getByPlaceholderText('Enter credential name'), 'New Token')
    // type-1 (HTTP Bearer Token) is auto-selected
    await user.type(screen.getByLabelText('Token', { selector: 'input' }), 'secret')
    await user.click(screen.getByRole('button', { name: 'Create credential' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('new-cred-123'))
    expect(onClose).toHaveBeenCalled()
  })

  describe('mutually exclusive field groups', () => {
    async function selectAAPType(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByLabelText('Credential type'))
      await user.click(screen.getByRole('option', credentialTypeOption('Ansible Automation Platform')))
    }

    async function selectAuthMethod(user: ReturnType<typeof userEvent.setup>, optionName: string) {
      await user.click(screen.getByLabelText('Auth method'))
      await user.click(screen.getByRole('option', { name: optionName }))
    }

    it('shows auth method dropdown for AAP credential type', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectAAPType(user)

      const authToggle = screen.getByLabelText('Auth method')
      expect(authToggle).toBeInTheDocument()
      expect(authToggle).toHaveTextContent('OAuth2 Token')
      await user.click(authToggle)
      expect(screen.getByRole('option', { name: 'OAuth2 Token' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: 'Basic Auth' })).toBeInTheDocument()
    })

    it('does not show auth method dropdown for types without mutually_exclusive', () => {
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      expect(screen.queryByLabelText('Auth method')).not.toBeInTheDocument()
    })

    it('shows only OAuth Token fields by default (first group selected)', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectAAPType(user)

      expect(screen.getByLabelText('OAuth Token', { selector: 'input' })).toBeInTheDocument()
      expect(screen.queryByLabelText('Username', { selector: 'input' })).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Password', { selector: 'input' })).not.toBeInTheDocument()
    })

    it('shows Username + Password fields when Basic Auth selected', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectAAPType(user)
      await selectAuthMethod(user, 'Basic Auth')

      expect(screen.getByLabelText('Username', { selector: 'input' })).toBeInTheDocument()
      expect(screen.getByLabelText('Password', { selector: 'input' })).toBeInTheDocument()
      expect(screen.queryByLabelText('OAuth Token', { selector: 'input' })).not.toBeInTheDocument()
    })

    it('clears hidden group values when switching groups', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectAAPType(user)
      // Fill OAuth Token
      await user.type(screen.getByLabelText('OAuth Token', { selector: 'input' }), 'my-token')
      // Switch to Basic Auth
      await selectAuthMethod(user, 'Basic Auth')
      // Switch back to OAuth2 Token
      await selectAuthMethod(user, 'OAuth2 Token')

      // Value should be cleared
      expect(screen.getByLabelText('OAuth Token', { selector: 'input' })).toHaveValue('')
    })

    it('pre-selects correct auth method in edit mode based on existing values', () => {
      const aapCredential = {
        id: 'cred-aap',
        name: 'My AAP',
        description: '',
        credential_type_id: 'type-aap',
        inputs: { username: 'admin', password: '$encrypted$' },
        enabled: true,
        labels: {},
        created_by: { id: '550e8400-e29b-41d4-a716-446655440001', name: 'user-1', type: 'user' },
        project_id: 'proj-1',
        created_at: '2026-03-01T00:00:00Z',
        updated_at: '2026-03-01T00:00:00Z',
      } as const

      detailCredential = aapCredential
      render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={aapCredential} />, { wrapper })

      // Basic Auth should be selected — the toggle displays the active group label
      expect(screen.getByLabelText('Auth method')).toHaveTextContent('Basic Auth')
      expect(screen.getByLabelText('Username', { selector: 'input' })).toBeInTheDocument()
      expect(screen.queryByLabelText('OAuth Token', { selector: 'input' })).not.toBeInTheDocument()
    })

    it('validates required_together — shows error when username is filled but password is not', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

      await selectAAPType(user)
      await selectAuthMethod(user, 'Basic Auth')
      await user.type(screen.getByPlaceholderText('Enter credential name'), 'Test AAP')
      await user.type(screen.getByLabelText('Username', { selector: 'input' }), 'admin')
      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      expect(screen.getByText('Password is required')).toBeInTheDocument()
    })

    it('has no accessibility violations with auth method dropdown', async () => {
      const user = userEvent.setup()
      const { container } = render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectAAPType(user)

      expect(await axe(container)).toHaveNoViolations()
    })
  })

  describe('mTLS Client Identity', () => {
    const storedIdentity: Credential = {
      ...mockCredential,
      name: 'Customer identity',
      credential_type_id: 'type-mtls',
      inputs: {
        client_certificate: certificate,
        client_private_key: '$encrypted$',
        client_key_passphrase: '$encrypted$',
      },
    }

    function renderIdentityCreate() {
      return render(
        <CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" preSelectedTypeId="type-mtls" />,
        { wrapper }
      )
    }

    async function fillIdentity(user: ReturnType<typeof userEvent.setup>) {
      await user.type(screen.getByLabelText('Credential name'), 'Customer identity')
      const certificateField = screen.getByRole('textbox', { name: 'Client certificate' })
      await user.clear(certificateField)
      await user.type(certificateField, certificate)
      await user.type(screen.getByRole('textbox', { name: 'Private key' }), privateKey)
    }

    it('shows certificate markers and keeps secrets masked until revealed with the keyboard', async () => {
      const user = userEvent.setup()
      renderIdentityCreate()
      const certificateField = screen.getByRole('textbox', { name: 'Client certificate' })
      const privateKeyField = screen.getByRole('textbox', { name: 'Private key' })
      const passphraseField = screen.getByLabelText('Key passphrase')
      const showPrivateKey = screen.getByRole('button', { name: 'Show Private key secret' })
      const showPassphrase = screen.getByRole('button', { name: 'Show Key passphrase secret' })
      const maskedPrivateKeySelector = `.${styles.maskedSecretTextarea} > textarea`

      expect(certificateField).toHaveValue(certificateMarkers)
      expect(certificateField).toHaveAccessibleDescription('Paste the certificate contents between the markers.')
      expect(certificateField).toBeRequired()
      expect(privateKeyField).toBeRequired()
      expect(passphraseField).not.toBeRequired()
      expect(showPrivateKey).toHaveAttribute('aria-disabled', 'true')
      expect(showPassphrase).toHaveAttribute('aria-disabled', 'true')
      expect(screen.queryByText(/required together/i)).not.toBeInTheDocument()

      await user.click(certificateField)
      await user.tab()
      expect(privateKeyField).toHaveFocus()
      await user.keyboard('key-fixture')
      expect(privateKeyField.matches(maskedPrivateKeySelector)).toBe(true)
      await user.tab()
      expect(showPrivateKey).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(privateKeyField.matches(maskedPrivateKeySelector)).toBe(false)
      expect(screen.getByRole('button', { name: 'Hide Private key secret' })).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(privateKeyField.matches(maskedPrivateKeySelector)).toBe(true)

      await user.tab()
      expect(passphraseField).toHaveFocus()
      await user.keyboard('phrase-fixture')
      expect(passphraseField).toHaveAttribute('type', 'password')
      await user.tab()
      expect(showPassphrase).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(passphraseField).toHaveAttribute('type', 'text')
      await user.keyboard('{Enter}')
      expect(passphraseField).toHaveAttribute('type', 'password')
      expect(await axe(screen.getByRole('dialog'))).toHaveNoViolations()
    })

    it('announces both missing fields when only the certificate markers are present', async () => {
      const user = userEvent.setup()
      renderIdentityCreate()
      await user.type(screen.getByLabelText('Credential name'), 'Customer identity')

      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      await waitFor(() => {
        expect(screen.getByRole('textbox', { name: 'Client certificate' })).toHaveAccessibleDescription(
          /^Client certificate is required\./
        )
        expect(screen.getByRole('textbox', { name: 'Private key' })).toHaveAccessibleDescription(
          /^Private key is required\./
        )
      })
      expect(screen.getByText('Private key is required.', { selector: '[aria-live="polite"]' })).toBeInTheDocument()
      expect(mockMutate).not.toHaveBeenCalled()
    })

    it.each(['', 'phrase-fixture'])('sends the identity fields with optional passphrase %j', async (passphrase) => {
      const user = userEvent.setup()
      renderIdentityCreate()
      await fillIdentity(user)
      if (passphrase) await user.type(screen.getByLabelText('Key passphrase'), passphrase)

      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalledOnce())
      const variables = mockMutate.mock.calls[0]?.[0] as { body: { credential_type_id: string; inputs: unknown } }
      expect(variables.body.credential_type_id).toBe('type-mtls')
      expect(variables.body.inputs).toEqual({
        client_certificate: certificate,
        client_private_key: privateKey,
        ...(passphrase ? { client_key_passphrase: passphrase } : {}),
      })
    })

    it('requires at least four characters for a supplied passphrase', async () => {
      const user = userEvent.setup()
      renderIdentityCreate()
      await fillIdentity(user)
      const passphraseField = screen.getByLabelText('Key passphrase')
      await user.type(passphraseField, 'abc')

      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      await waitFor(() =>
        expect(passphraseField).toHaveAccessibleDescription(/^Key passphrase must be at least 4 characters\./)
      )
      expect(mockMutate).not.toHaveBeenCalled()
    })

    it('keeps the blanked key and the untouched passphrase on edit', async () => {
      const user = userEvent.setup()
      detailCredential = storedIdentity
      render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={storedIdentity} />, { wrapper })
      const privateKeyField = screen.getByRole('textbox', { name: 'Private key' })
      const passphraseField = screen.getByLabelText('Key passphrase')
      expect(screen.getByRole('textbox', { name: 'Client certificate' })).toHaveValue(certificate)
      expect(privateKeyField).toHaveValue('')
      expect(passphraseField).toHaveValue('')
      expect(privateKeyField).toHaveAttribute('placeholder', '••••••••')
      expect(passphraseField).toHaveAttribute('placeholder', '••••••••')
      await user.type(privateKeyField, 'temporary key')
      await user.clear(privateKeyField)

      await user.click(screen.getByRole('button', { name: 'Save changes' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalledOnce())
      expect(mockMutate.mock.calls[0]?.[0]).toHaveProperty('body.inputs', storedIdentity.inputs)
    })

    it('clears the stored passphrase when rotating to an unprotected key', async () => {
      const user = userEvent.setup()
      detailCredential = storedIdentity
      render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={storedIdentity} />, { wrapper })
      const rotatedCertificate = certificate.replace('certificate-fixture', 'rotated-certificate-fixture')
      const certificateField = screen.getByRole('textbox', { name: 'Client certificate' })
      const passphraseField = screen.getByLabelText('Key passphrase')
      await user.clear(certificateField)
      await user.type(certificateField, rotatedCertificate)
      await user.type(screen.getByRole('textbox', { name: 'Private key' }), privateKey)
      await user.click(screen.getByRole('button', { name: 'Clear stored passphrase' }))
      expect(passphraseField).toHaveFocus()
      expect(passphraseField).not.toHaveAttribute('placeholder', '••••••••')
      expect(mockMutate).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'Save changes' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalledOnce())
      expect(mockMutate.mock.calls[0]?.[0]).toHaveProperty('body.inputs', {
        client_certificate: rotatedCertificate,
        client_private_key: privateKey,
        client_key_passphrase: null,
      })
    })

    it.each([
      ['MTLS_INVALID_CLIENT_CERTIFICATE', 'Client certificate', 'Enter a valid PEM client certificate.'],
      ['MTLS_INVALID_PRIVATE_KEY', 'Private key', 'Enter a valid PEM private key.'],
      ['MTLS_CERTIFICATE_KEY_MISMATCH', 'Private key', 'The private key must match the client certificate.'],
      ['MTLS_WRONG_PASSPHRASE', 'Key passphrase', 'The key passphrase could not open the private key.'],
    ])('attaches server error %s to the relevant field', async (code, fieldLabel, detail) => {
      const user = userEvent.setup()
      mockMutate.mockImplementation((_request: unknown, callbacks: { onError: (error: unknown) => void }) => {
        callbacks.onError({ code, detail })
      })
      renderIdentityCreate()
      await fillIdentity(user)

      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      const field = screen.getByLabelText(fieldLabel)
      await waitFor(() => expect(field).toHaveAttribute('aria-invalid', 'true'))
      expect(field).toHaveAccessibleDescription(expect.stringContaining(detail))
      expect(field).not.toHaveAccessibleDescription(/key-fixture/)
    })
  })

  describe('Kafka', () => {
    const kafkaCredential = {
      id: 'cred-kafka',
      name: 'Kafka Cluster',
      description: '',
      credential_type_id: 'type-kafka',
      inputs: { username: 'listener', password: '$encrypted$' },
      enabled: true,
      labels: {},
      created_by: { id: '550e8400-e29b-41d4-a716-446655440001', name: 'user-1', type: 'user' },
      project_id: 'proj-1',
      created_at: '2026-03-01T00:00:00Z',
      updated_at: '2026-03-01T00:00:00Z',
    } as const

    async function selectKafkaType(user: ReturnType<typeof userEvent.setup>) {
      await user.click(screen.getByLabelText('Credential type'))
      await user.click(screen.getByRole('option', credentialTypeOption('Kafka')))
    }

    it('renders username and password fields', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectKafkaType(user)

      expect(screen.getByLabelText('Username', { selector: 'input' })).toBeInTheDocument()
      expect(screen.getByLabelText('Password', { selector: 'input' })).toHaveAttribute('type', 'password')
    })

    it('explains which connection modes require SASL fields', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await user.click(screen.getByRole('button', { name: 'Credential type' }))

      const listbox = screen.getByRole('listbox', { name: 'Credential type options' })
      const kafkaOption = within(listbox).getByRole('option', credentialTypeOption('Kafka'))
      expect(kafkaOption).toHaveTextContent('Kafka connection credential; SASL_SSL requires a username and password')

      await user.click(kafkaOption)
      await user.click(screen.getByRole('button', { name: 'Username help' }))
      expect(await screen.findByText('Required for SASL_SSL. Leave blank for SSL or opted-in PLAINTEXT.')).toBeVisible()
    })

    it('creates a credential with empty inputs for SSL or opted-in PLAINTEXT', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

      await selectKafkaType(user)
      expect(screen.getByLabelText('Username', { selector: 'input' })).not.toBeRequired()
      expect(screen.getByLabelText('Password', { selector: 'input' })).not.toBeRequired()
      await user.type(screen.getByLabelText('Credential name'), 'Kafka TLS runtime')
      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalled())
      const variables: unknown = mockMutate.mock.calls[0]?.[0]
      expect(variables).toMatchObject({
        body: {
          name: 'Kafka TLS runtime',
          credential_type_id: 'type-kafka',
          project_id: 'proj-1',
        },
      })
      expect(variables).toHaveProperty('body.inputs', {})
    })

    it.each([
      { field: 'Username', value: 'listener', missing: 'Password' },
      { field: 'Password', value: 'listener-secret', missing: 'Username' },
    ])('requires $missing when $field is supplied', async ({ field, value, missing }) => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

      await selectKafkaType(user)
      await user.type(screen.getByLabelText('Credential name'), 'Kafka SASL runtime')
      await user.type(screen.getByLabelText(field, { selector: 'input' }), value)
      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      expect(await screen.findByText(`${missing} is required`)).toBeInTheDocument()
      expect(mockMutate).not.toHaveBeenCalled()
    })

    it('keeps the stored password out of the readable field', () => {
      detailCredential = kafkaCredential
      render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={kafkaCredential} />, { wrapper })

      const password = screen.getByLabelText('Password', { selector: 'input' })
      expect(password).toHaveAttribute('type', 'password')
      expect(password).toHaveValue('')
      expect(screen.queryByDisplayValue('listener-secret')).not.toBeInTheDocument()
    })

    it('preserves the masked password when the username changes', async () => {
      const user = userEvent.setup()
      detailCredential = kafkaCredential
      render(<CredentialFormModal isOpen onClose={vi.fn()} credentialToEdit={kafkaCredential} />, { wrapper })

      const username = screen.getByLabelText('Username', { selector: 'input' })
      await user.clear(username)
      await user.type(username, 'updated-listener')
      await user.click(screen.getByRole('button', { name: 'Save credential' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalled())
      const callArgs = mockMutate.mock.calls[0][0] as { body: { inputs: Record<string, string> } }
      expect(callArgs.body.inputs).toEqual({ username: 'updated-listener', password: '$encrypted$' })
    })

    it('sends the username and password in the create payload', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

      await selectKafkaType(user)
      await user.type(screen.getByLabelText('Credential name'), 'Kafka Cluster')
      await user.type(screen.getByLabelText('Username', { selector: 'input' }), 'listener')
      await user.type(screen.getByLabelText('Password', { selector: 'input' }), 'listener-secret')
      await user.click(screen.getByRole('button', { name: 'Create credential' }))

      await waitFor(() => expect(mockMutate).toHaveBeenCalled())
      const callArgs = mockMutate.mock.calls[0][0] as { body: { inputs: Record<string, string> } }
      expect(callArgs.body.inputs).toEqual({ username: 'listener', password: 'listener-secret' })
      expect(callArgs.body).toHaveProperty('credential_type_id', 'type-kafka')
    })

    it('supports keyboard access to the username and password fields', async () => {
      const user = userEvent.setup()
      render(<CredentialFormModal isOpen onClose={vi.fn()} defaultProjectId="proj-1" />, { wrapper })

      await selectKafkaType(user)
      const username = screen.getByLabelText('Username', { selector: 'input' })
      username.focus()
      await user.keyboard('listener')
      await user.tab()
      expect(screen.getByRole('button', { name: 'Password help' })).toHaveFocus()
      await user.tab()

      expect(screen.getByLabelText('Password', { selector: 'input' })).toHaveFocus()
      expect(username).toHaveValue('listener')
    })

    it('has no accessibility violations', async () => {
      const user = userEvent.setup()
      const { container } = render(<CredentialFormModal isOpen onClose={vi.fn()} />, { wrapper })

      await selectKafkaType(user)

      expect(await axe(container)).toHaveNoViolations()
    })
  })
})
