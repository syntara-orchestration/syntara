import type { IntegrationsAPI } from '@syntara/contracts'
import { useQuery } from '@tanstack/react-query'

import { integrationsFetchClient } from '../../../client'
import { fetchAllPages, MAX_PAGE_SIZE } from '../../../utils/fetchAllPages'
import { projectIdParam } from '../../../utils/queryParams'

type IntegrationRead = IntegrationsAPI.components['schemas']['CatalogIntegrationRead']

export function useIntegrationOptions(integrationType: IntegrationRead['integration_type'], projectId?: string) {
  const query = useQuery({
    queryKey: ['integration-options', integrationType, projectId],
    queryFn: async () => ({
      resources: await fetchAllPages<IntegrationRead>((cursor) =>
        integrationsFetchClient.GET(integrationType === 'http' ? '/http_integrations' : '/integrations', {
          params: {
            query: {
              integration_type: integrationType,
              enabled: true,
              sort: 'name',
              limit: MAX_PAGE_SIZE,
              cursor,
              ...projectIdParam(projectId),
            },
          },
        })
      ),
    }),
  })
  return { data: query.data, isPending: query.isPending, isError: query.isError, refetch: query.refetch }
}
