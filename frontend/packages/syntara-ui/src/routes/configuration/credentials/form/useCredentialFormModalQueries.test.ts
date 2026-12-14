import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { credentialsClient } from '../../../../client'

import { useCredentialFormModalQueries } from './useCredentialFormModalQueries'

vi.mock('../../../../client', () => ({
  credentialsClient: {
    useQuery: vi.fn(),
  },
}))

const mockUseQuery = vi.mocked(credentialsClient.useQuery)

describe('useCredentialFormModalQueries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseQuery.mockReturnValue({
      data: {
        resources: [
          { id: 'type-1', name: 'HTTP Bearer Token', inputs: { fields: [], required: [] }, injectors: {} },
          { id: 'type-2', name: 'Other', inputs: { fields: [], required: [] }, injectors: {} },
        ],
      },
      isPending: false,
      isError: false,
      error: null,
    })
  })

  it('returns all credential types when no compatibility filter is set', async () => {
    const { result } = renderHook(() => useCredentialFormModalQueries(undefined, 'type-1'))

    expect(mockUseQuery).toHaveBeenCalledWith('get', '/credential_types')

    await waitFor(() => {
      expect(result.current.allTypes).toHaveLength(2)
      expect(result.current.types).toHaveLength(2)
    })
    expect(result.current.selectedType?.id).toBe('type-1')
    expect(result.current.typeInputs).not.toBeNull()
  })

  it('filters types by compatible names', async () => {
    const { result } = renderHook(() => useCredentialFormModalQueries(['HTTP Bearer Token'], 'type-1'))

    expect(mockUseQuery).toHaveBeenCalledWith('get', '/credential_types')

    await waitFor(() => {
      expect(result.current.allTypes).toHaveLength(2)
      expect(result.current.types).toHaveLength(1)
    })
    expect(result.current.types[0]?.name).toBe('HTTP Bearer Token')
  })
})
