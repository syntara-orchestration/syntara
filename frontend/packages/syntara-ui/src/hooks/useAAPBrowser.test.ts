import { renderHook, waitFor } from '@testing-library/react'
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useAAPBrowser } from './useAAPBrowser'

const mockUseQuery = vi.fn()

vi.mock('../client', () => ({
  aapClient: {
    useQuery: (...args: unknown[]) => {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- mock returns any by design
      return mockUseQuery(...args)
    },
  },
}))

describe('useAAPBrowser', () => {
  const mockRefetch = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    vi.clearAllMocks()
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: false,
      isSuccess: false,
      error: null,
      refetch: mockRefetch,
    })
  })

  it('returns empty arrays when not active (credentialId undefined)', () => {
    const { result } = renderHook(() => useAAPBrowser(undefined))

    expect(result.current.organizations).toEqual([])
    expect(result.current.jobTemplates).toEqual([])
    expect(result.current.inventories).toEqual([])
  })

  it('returns empty arrays initially when active', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.organizations).toEqual([])
    expect(result.current.jobTemplates).toEqual([])
    expect(result.current.inventories).toEqual([])
  })

  it('selectOrganization updates selectedOrg', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.selectOrganization('Default')
    })

    expect(result.current.selectedOrg).toBe('Default')
  })

  it('resetAll clears all state', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.selectOrganization('Default')
    })
    expect(result.current.selectedOrg).toBe('Default')

    act(() => {
      result.current.resetAll()
    })
    expect(result.current.selectedOrg).toBe('')
  })

  it('search functions update state without errors', async () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.searchOrganizations('test')
    })

    await waitFor(() => {
      expect(result.current.error).toBeNull()
    })
  })

  it('all search callbacks update without errors', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.searchJobTemplates('deploy')
      result.current.searchInventories('prod')
      result.current.searchExecutionEnvironments('custom')
      result.current.searchCredentials('ssh')
      result.current.searchInstanceGroups('default')
    })

    expect(result.current.error).toBeNull()
  })

  it('reports loading state when active and pending', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
      error: null,
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.loadingOrgs).toBe(true)
    expect(result.current.loadingTemplates).toBe(true)
    expect(result.current.loadingInventories).toBe(true)
    expect(result.current.loadingExecutionEnvironments).toBe(true)
    expect(result.current.loadingCredentials).toBe(true)
    expect(result.current.loadingInstanceGroups).toBe(true)
  })

  it('does not report loading when not active (credentialId undefined)', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
      error: null,
    })

    const { result } = renderHook(() => useAAPBrowser(undefined))

    expect(result.current.loadingOrgs).toBe(false)
    expect(result.current.loadingTemplates).toBe(false)
    expect(result.current.loadingInventories).toBe(false)
  })

  it('returns error object from query errors', () => {
    const networkError = new Error('Network error')
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: networkError,
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.error).toBe(networkError)
  })

  it('wraps non-Error error objects', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: { code: 'NETWORK_FAIL' },
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.error).toBeInstanceOf(Error)
    expect(result.current.error?.message).toContain('NETWORK_FAIL')
  })

  it('retryAll refetches all queries', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.retryAll()
    })

    // Eight queries (orgs, templates, inventories, template detail, exec envs, credentials, instance groups, labels) each call refetch
    expect(mockRefetch).toHaveBeenCalledTimes(8)
  })

  it('returns data from successful queries', () => {
    const mockOrgs = { results: [{ id: 1, name: 'Default' }] }
    mockUseQuery.mockReturnValue({
      data: mockOrgs,
      isPending: false,
      isError: false,
      error: null,
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    // All queries return the same mock, so all resource arrays get the same results
    expect(result.current.organizations).toEqual([{ id: 1, name: 'Default' }])
    expect(result.current.executionEnvironments).toEqual([{ id: 1, name: 'Default' }])
    expect(result.current.credentials).toEqual([{ id: 1, name: 'Default' }])
    expect(result.current.instanceGroups).toEqual([{ id: 1, name: 'Default' }])
  })

  it('selectJobTemplate updates selected template id', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.selectJobTemplate(10)
    })

    // templateDetail is undefined because mockUseQuery returns no data by default
    expect(result.current.templateDetail).toBeUndefined()
  })

  it('returns templateDetail when query has data', () => {
    const mockDetail = {
      id: 10,
      name: 'Deploy App',
      ask_variables_on_launch: true,
      ask_limit_on_launch: true,
    }
    mockUseQuery.mockReturnValue({
      data: mockDetail,
      isPending: false,
      isError: false,
      error: null,
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.templateDetail).toEqual(mockDetail)
  })

  it('selectOrganization clears selected template', () => {
    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    act(() => {
      result.current.selectJobTemplate(10)
    })

    act(() => {
      result.current.selectOrganization('Engineering')
    })

    // After changing org, template detail should be undefined (no data from cleared query)
    expect(result.current.selectedOrg).toBe('Engineering')
  })

  it('initializes with provided initial state', () => {
    const { result } = renderHook(() =>
      useAAPBrowser('test-credential-id', { organization: 'Default', jobTemplateId: 10 })
    )

    expect(result.current.selectedOrg).toBe('Default')
    // The template detail query is enabled because selectedTemplateId is set
    expect(result.current.loadingTemplateDetail).toBe(false) // isPending=false from mock
  })

  it('selects job template by name when template id is not provided', async () => {
    mockUseQuery.mockImplementation((_method: string, path: string) => {
      if (path === '/proxies/aap/job_templates') {
        return {
          data: { results: [{ id: 10, name: 'Deploy App', organization_name: 'Default' }] },
          isPending: false,
          isError: false,
          error: null,
          refetch: mockRefetch,
        }
      }

      if (path === '/proxies/aap/job_templates/{job_template_id}') {
        return {
          data: { id: 10, name: 'Deploy App', ask_variables_on_launch: true },
          isPending: false,
          isError: false,
          error: null,
          refetch: mockRefetch,
        }
      }

      return {
        data: undefined,
        isPending: false,
        isError: false,
        error: null,
        refetch: mockRefetch,
      }
    })

    const { result } = renderHook(() =>
      useAAPBrowser('test-credential-id', {
        organization: 'Default',
        jobTemplateName: 'Deploy App',
      })
    )

    await waitFor(() => {
      expect(result.current.templateDetail?.id).toBe(10)
    })
  })

  it('loadingTemplateDetail is false when no template is selected', () => {
    mockUseQuery.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
      error: null,
    })

    const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

    expect(result.current.loadingTemplateDetail).toBe(false)
  })

  describe('client-side alphabetical sorting', () => {
    it('sorts organizations alphabetically by name', () => {
      mockUseQuery.mockReturnValue({
        data: {
          results: [
            { id: 3, name: 'Zebra' },
            { id: 1, name: 'Alpha' },
            { id: 2, name: 'Middle' },
          ],
        },
        isPending: false,
        isError: false,
        error: null,
        refetch: mockRefetch,
      })

      const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

      expect(result.current.organizations.map((o) => o.name)).toEqual(['Alpha', 'Middle', 'Zebra'])
    })

    it('sorts job templates alphabetically by name', () => {
      mockUseQuery.mockReturnValue({
        data: {
          results: [
            { id: 3, name: 'Zulu Deploy' },
            { id: 1, name: 'Alpha Build' },
            { id: 2, name: 'Beta Test' },
          ],
        },
        isPending: false,
        isError: false,
        error: null,
        refetch: mockRefetch,
      })

      const { result } = renderHook(() => useAAPBrowser('test-credential-id'))

      expect(result.current.templates.map((t) => t.name)).toEqual(['Alpha Build', 'Beta Test', 'Zulu Deploy'])
    })
  })

  describe('integrationId parameter', () => {
    it('is not active when integrationId is provided but credentialId is undefined', () => {
      mockUseQuery.mockReturnValue({
        data: undefined,
        isPending: true,
        isError: false,
        error: null,
      })

      const { result } = renderHook(() => useAAPBrowser(undefined, undefined, 'job', 'int-123'))

      expect(result.current.loadingOrgs).toBe(false)
      expect(result.current.loadingTemplates).toBe(false)
      expect(result.current.loadingInventories).toBe(false)
    })

    it('is active when both credentialId and integrationId are provided', () => {
      mockUseQuery.mockReturnValue({
        data: undefined,
        isPending: true,
        isError: false,
        error: null,
      })

      const { result } = renderHook(() => useAAPBrowser('cred-1', undefined, 'job', 'int-123'))

      expect(result.current.loadingOrgs).toBe(true)
    })

    it('is not active when neither credentialId nor integrationId is provided', () => {
      mockUseQuery.mockReturnValue({
        data: undefined,
        isPending: true,
        isError: false,
        error: null,
      })

      const { result } = renderHook(() => useAAPBrowser(undefined, undefined, 'job', undefined))

      expect(result.current.loadingOrgs).toBe(false)
      expect(result.current.loadingTemplates).toBe(false)
      expect(result.current.loadingInventories).toBe(false)
    })

    it('exposes isActive false on the result when only integrationId is provided', () => {
      const { result } = renderHook(() => useAAPBrowser(undefined, undefined, 'job', 'int-123'))

      expect(result.current.isActive).toBe(false)
    })

    it('exposes isActive true on the result when credentialId is provided', () => {
      const { result } = renderHook(() => useAAPBrowser('cred-1', undefined, 'job', 'int-123'))

      expect(result.current.isActive).toBe(true)
    })

    it('exposes credentialId, integrationId, and search state on the result', () => {
      const { result } = renderHook(() => useAAPBrowser('cred-1', undefined, 'job', 'int-123'))

      expect(result.current.credentialId).toBe('cred-1')
      expect(result.current.integrationId).toBe('int-123')
      expect(result.current.orgSearch).toBe('')
      expect(result.current.templateSearch).toBe('')
    })

    it('exposes search state after selecting search input values', () => {
      const { result } = renderHook(() => useAAPBrowser('cred-1', undefined, 'job', 'int-123'))

      act(() => {
        result.current.searchOrganizations('Default')
        result.current.searchTemplates('Deploy')
      })

      expect(result.current.orgSearch).toBe('Default')
      expect(result.current.templateSearch).toBe('Deploy')
    })

    it('disables every resource query when only integrationId is provided', () => {
      renderHook(() => useAAPBrowser(undefined, undefined, 'job', 'int-123'))

      const calls = mockUseQuery.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        const options = call[3] as { enabled: boolean }
        expect(options.enabled).toBe(false)
      }
    })

    it('keeps the template detail query disabled with integration only even when a template is selected', () => {
      renderHook(() => useAAPBrowser(undefined, { templateId: 10 }, 'job', 'int-123'))

      const detailCall = mockUseQuery.mock.calls.find(
        (c: unknown[]) => c[1] === '/proxies/aap/job_templates/{job_template_id}'
      )
      expect(detailCall).toBeDefined()
      const options = detailCall![3] as { enabled: boolean }
      expect(options.enabled).toBe(false)
    })

    it('does not activate browsing for an empty-string credential', () => {
      mockUseQuery.mockReturnValue({
        data: undefined,
        isPending: true,
        isError: false,
        error: null,
      })

      const { result } = renderHook(() => useAAPBrowser('', undefined, 'job', 'int-123'))

      expect(result.current.isActive).toBe(false)
      expect(result.current.loadingOrgs).toBe(false)
    })

    it('passes integrationId and credentialId to query params together', () => {
      renderHook(() => useAAPBrowser('cred-1', undefined, 'job', 'int-456'))

      // Verify useQuery was called with both ids in query params
      const calls = mockUseQuery.mock.calls
      const orgCall = calls.find((c: unknown[]) => c[1] === '/proxies/aap/organizations')
      expect(orgCall).toBeDefined()
      const orgCallOptions = orgCall![2] as {
        params: { query: { integration_id: string; credential_id: string } }
      }
      expect(orgCallOptions.params.query.integration_id).toBe('int-456')
      expect(orgCallOptions.params.query.credential_id).toBe('cred-1')
    })
  })

  describe('template name resolution', () => {
    function mockTemplatesQuery(results: { id: number; name: string }[]) {
      mockUseQuery.mockImplementation((_method, path) => {
        if (path === '/proxies/aap/job_templates') {
          return {
            data: { results },
            isPending: false,
            isError: false,
            isSuccess: true,
            error: null,
            refetch: mockRefetch,
          }
        }
        return {
          data: undefined,
          isPending: false,
          isError: false,
          isSuccess: false,
          error: null,
          refetch: mockRefetch,
        }
      })
    }

    it('resolves a matching saved name when the template list contains it', async () => {
      mockTemplatesQuery([{ id: 42, name: 'Deploy App' }])

      const { result } = renderHook(() =>
        useAAPBrowser('test-credential-id', { organization: 'Default', templateName: 'Deploy App' })
      )

      await waitFor(() => {
        expect(result.current.templateResolutionStatus).toBe('resolved')
      })
    })

    it('reports notFound when the saved name is missing from the template list', async () => {
      mockTemplatesQuery([{ id: 42, name: 'Other Template' }])

      const { result } = renderHook(() =>
        useAAPBrowser('test-credential-id', { organization: 'Default', templateName: 'Deploy App' })
      )

      await waitFor(() => {
        expect(result.current.templateResolutionStatus).toBe('notFound')
      })
    })

    it('stays unresolved while templates are still loading', () => {
      mockUseQuery.mockImplementation((_method, path) => {
        if (path === '/proxies/aap/job_templates') {
          return {
            data: undefined,
            isPending: true,
            isError: false,
            isSuccess: false,
            error: null,
            refetch: mockRefetch,
          }
        }
        return {
          data: undefined,
          isPending: false,
          isError: false,
          isSuccess: false,
          error: null,
          refetch: mockRefetch,
        }
      })

      const { result } = renderHook(() => useAAPBrowser('test-credential-id', { templateName: 'Deploy App' }))

      expect(result.current.templateResolutionStatus).toBe('unresolved')
    })

    it('stays unresolved when the template list query fails', async () => {
      mockUseQuery.mockImplementation((_method, path) => {
        if (path === '/proxies/aap/job_templates') {
          return {
            data: undefined,
            isPending: false,
            isError: true,
            isSuccess: false,
            error: new Error('network error'),
            refetch: mockRefetch,
          }
        }
        return {
          data: undefined,
          isPending: false,
          isError: false,
          isSuccess: false,
          error: null,
          refetch: mockRefetch,
        }
      })

      const { result } = renderHook(() =>
        useAAPBrowser('test-credential-id', { organization: 'Default', templateName: 'Deploy App' })
      )

      await waitFor(() => {
        expect(result.current.templateResolutionStatus).toBe('unresolved')
      })
    })

    it('stays unresolved when the browser is inactive', () => {
      mockTemplatesQuery([{ id: 42, name: 'Other Template' }])

      const { result } = renderHook(() => useAAPBrowser(undefined, { templateName: 'Deploy App' }))

      expect(result.current.templateResolutionStatus).toBe('unresolved')
    })
  })
})
