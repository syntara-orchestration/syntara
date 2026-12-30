import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { axe } from 'vitest-axe'

import { usersClient } from '../../../client'
import { AlertProvider } from '../../../providers/alerts/AlertProvider'

import { IdentityActionsKebab, IdentityDialogs } from './IdentityDialogs'
import type { UserIdentity } from './identityUtils'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

vi.mock('../../../client', () => ({
  usersClient: {
    useQuery: vi.fn(),
    useMutation: vi.fn(),
  },
  authMiddleware: { onRequest: vi.fn() },
  interfaceTagMiddleware: { onRequest: vi.fn() },
}))

vi.mock('../../../hooks/routing/navigate', () => ({
  navigate: vi.fn(),
}))

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

const mockIdentity: UserIdentity = {
  id: 'id-1',
  user_id: 'user-1',
  identity_provider_id: 'provider-1',
  issuer: 'https://login.example.com',
  subject: 'sub-abc',
  created_at: '2026-01-15T00:00:00Z',
  updated_at: '2026-01-15T00:00:00Z',
  last_used_at: '2026-03-10T14:30:00Z',
  provider_name: 'Azure',
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AlertProvider>{children}</AlertProvider>
  </QueryClientProvider>
)

function setupMocks() {
  vi.mocked(usersClient.useQuery).mockReturnValue({
    data: { resources: [] },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  })

  vi.mocked(usersClient.useMutation).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  })
}

const defaultDialogProps = {
  identityToDetach: null as UserIdentity | null,
  isDetaching: false,
  onConfirmDetach: vi.fn(),
  onCancelDetach: vi.fn(),
}

function renderDialogs(overrides: Partial<typeof defaultDialogProps> = {}) {
  const props = { ...defaultDialogProps, ...overrides }
  return { ...render(<IdentityDialogs {...props} />, { wrapper }), props }
}

// ---------------------------------------------------------------------------
// IdentityDialogs
// ---------------------------------------------------------------------------

describe('IdentityDialogs', () => {
  beforeEach(() => {
    queryClient.clear()
    vi.clearAllMocks()
    setupMocks()
  })

  // ---- Detach dialog -------------------------------------------------------

  describe('DetachConfirmModal', () => {
    it('does not render when identityToDetach is null', () => {
      renderDialogs({ identityToDetach: null })

      expect(screen.queryByText('Disconnect identity?')).not.toBeInTheDocument()
    })

    it('renders identity details when identityToDetach is set', () => {
      renderDialogs({ identityToDetach: mockIdentity })

      expect(screen.getByText('Disconnect identity?')).toBeInTheDocument()
      expect(screen.getByText('Azure')).toBeInTheDocument()
      expect(screen.getByText('https://login.example.com')).toBeInTheDocument()
      expect(screen.getByText('sub-abc')).toBeInTheDocument()
    })

    it('calls onConfirmDetach when Disconnect is clicked', async () => {
      const user = userEvent.setup()
      const { props } = renderDialogs({ identityToDetach: mockIdentity })

      await user.click(screen.getByRole('button', { name: 'Disconnect identity' }))

      expect(props.onConfirmDetach).toHaveBeenCalledTimes(1)
    })

    it('calls onCancelDetach when Cancel is clicked', async () => {
      const user = userEvent.setup()
      const { props } = renderDialogs({ identityToDetach: mockIdentity })

      await user.click(screen.getByRole('button', { name: 'Cancel' }))

      expect(props.onCancelDetach).toHaveBeenCalledTimes(1)
    })

    it('disables Disconnect button while detaching', () => {
      renderDialogs({ identityToDetach: mockIdentity, isDetaching: true })

      expect(screen.getByRole('button', { name: /Disconnect/ })).toBeDisabled()
    })

    it('has no accessibility violations', async () => {
      const { baseElement } = renderDialogs({ identityToDetach: mockIdentity })

      const results = await axe(baseElement)
      expect(results).toHaveNoViolations()
    })
  })

  // ---- Closed state --------------------------------------------------------

  it('has no accessibility violations when all dialogs are closed', async () => {
    const { baseElement } = renderDialogs()

    const results = await axe(baseElement)
    expect(results).toHaveNoViolations()
  })
})

// ---------------------------------------------------------------------------
// IdentityActionsKebab
// ---------------------------------------------------------------------------

describe('IdentityActionsKebab', () => {
  const defaultConnectedProps = {
    kind: 'connected' as const,
    isLastIdentity: false,
    isDetaching: false,
    onDisconnect: vi.fn(),
  }

  function renderKebab(props: Parameters<typeof IdentityActionsKebab>[0]) {
    return render(<IdentityActionsKebab {...props} />)
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('always renders the kebab toggle', () => {
    renderKebab(defaultConnectedProps)
    expect(screen.getByRole('button', { name: 'Identity actions' })).toBeInTheDocument()
  })

  describe('connected row', () => {
    it('shows enabled Disconnect when not last identity', async () => {
      const user = userEvent.setup()
      renderKebab(defaultConnectedProps)

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))

      const disconnectItem = screen.getByRole('menuitem', { name: 'Disconnect identity' })
      expect(disconnectItem).not.toHaveAttribute('aria-disabled', 'true')
    })

    it('calls onDisconnect when Disconnect is clicked', async () => {
      const user = userEvent.setup()
      const onDisconnect = vi.fn()
      renderKebab({ ...defaultConnectedProps, onDisconnect })

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))
      await user.click(screen.getByRole('menuitem', { name: 'Disconnect identity' }))

      expect(onDisconnect).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'Identity actions' })).toHaveAttribute('aria-expanded', 'false')
    })

    it('disables Disconnect while a detach is in progress', async () => {
      const user = userEvent.setup()
      const onDisconnect = vi.fn()
      renderKebab({ ...defaultConnectedProps, isDetaching: true, onDisconnect })

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))

      const disconnectItem = screen.getByRole('menuitem', { name: 'Disconnect identity' })
      expect(disconnectItem).toHaveAttribute('aria-disabled', 'true')

      await user.click(disconnectItem)
      expect(onDisconnect).not.toHaveBeenCalled()
    })

    it('shows disabled Disconnect with tooltip when last identity', async () => {
      const user = userEvent.setup()
      renderKebab({ ...defaultConnectedProps, isLastIdentity: true })

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))

      const disconnectItem = screen.getByRole('menuitem', { name: 'Disconnect identity' })
      expect(disconnectItem).toHaveAttribute('aria-disabled', 'true')

      await user.hover(disconnectItem)
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Cannot disconnect the only sign-in method')
    })

    it('shows the permission explanation when Disconnect is not allowed', async () => {
      const user = userEvent.setup()
      const detachTooltip = 'You do not have permission to disconnect identities'
      renderKebab({ ...defaultConnectedProps, canDetach: false, detachTooltip })

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))

      const disconnectItem = screen.getByRole('menuitem', { name: 'Disconnect identity' })
      expect(disconnectItem).toHaveAttribute('aria-disabled', 'true')

      await user.hover(disconnectItem)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(detachTooltip)
    })

    it('omits an empty permission explanation', async () => {
      const user = userEvent.setup()
      renderKebab({ ...defaultConnectedProps, canDetach: false, detachTooltip: '' })

      await user.click(screen.getByRole('button', { name: 'Identity actions' }))

      const disconnectItem = screen.getByRole('menuitem', { name: 'Disconnect identity' })
      expect(disconnectItem).toHaveAttribute('aria-disabled', 'true')

      await user.hover(disconnectItem)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    })
  })

  it('has no accessibility violations (connected)', async () => {
    const { container } = renderKebab(defaultConnectedProps)
    expect(await axe(container)).toHaveNoViolations()
  })
})
