import { useParams } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'

import { FeatureFlagsProvider } from '../../providers/feature-flags-provider'
import { expectPageTitle } from '../../test/pageTitle'
import { routerTestState } from '../../test/setup'
import { toFeatureFlagKey } from '../../utils/feature-flags'

import BuilderEdit from './BuilderEdit'

let mockWorkflowQuery: { data: unknown; error: unknown; isLoading: boolean } = {
  data: undefined,
  error: null,
  isLoading: true,
}

vi.mock('../../client', () => ({
  workflowClient: {
    useQuery: () => mockWorkflowQuery,
  },
  executionsClient: {
    useQuery: () => ({ data: undefined }),
  },
}))

vi.mock('./BuilderContent', () => ({
  BuilderContent: (props: { initialViewVersion?: number | null }) => (
    <div data-testid="builder-content" data-version={props.initialViewVersion ?? 'none'} />
  ),
}))

const workflowBuilderQolStorageKey = toFeatureFlagKey('workflow_builder_qol')

function renderBuilderEdit() {
  return render(
    <FeatureFlagsProvider>
      <BuilderEdit />
    </FeatureFlagsProvider>
  )
}

describe('BuilderEdit', () => {
  beforeEach(() => {
    routerTestState.searchStr = ''
    globalThis.localStorage.removeItem(workflowBuilderQolStorageKey)
    vi.mocked(useParams).mockReturnValue({ workflowId: 'wf-1' })
    mockWorkflowQuery = { data: undefined, error: null, isLoading: true }
  })

  it('renders loading state', () => {
    renderBuilderEdit()

    expect(screen.getByRole('heading', { level: 1, name: 'Loading workflow' })).toBeInTheDocument()
    expectPageTitle('Loading workflow | Workflows | Syntara')
  })

  it('omits the classic page header while loading when QoL is enabled', () => {
    globalThis.localStorage.setItem(workflowBuilderQolStorageKey, 'true')
    renderBuilderEdit()

    const heading = screen.getByRole('heading', { level: 1, name: 'Loading workflow' })
    expect(heading).toHaveClass('pf-v6-u-screen-reader')
  })

  it('renders error state when query fails', () => {
    mockWorkflowQuery = { data: undefined, error: new Error('Not found'), isLoading: false }
    renderBuilderEdit()

    expect(screen.getByRole('heading', { level: 1, name: 'Error loading workflow' })).toBeInTheDocument()
    expectPageTitle('Error loading workflow | Workflows | Syntara')
  })

  it.each([
    { caseName: 'valid version param', searchStr: '?version=3', expectedVersion: '3' },
    { caseName: 'no version param', searchStr: '', expectedVersion: 'none' },
    { caseName: 'non-numeric version param', searchStr: '?version=abc', expectedVersion: 'none' },
    { caseName: 'negative version param', searchStr: '?version=-1', expectedVersion: 'none' },
    { caseName: 'zero version param', searchStr: '?version=0', expectedVersion: 'none' },
  ])('passes initialViewVersion for $caseName', ({ searchStr, expectedVersion }) => {
    routerTestState.searchStr = searchStr
    mockWorkflowQuery = { data: { id: 'wf-1', name: 'test' }, error: null, isLoading: false }
    renderBuilderEdit()

    expect(screen.getByTestId('builder-content')).toHaveAttribute('data-version', expectedVersion)
  })
})
