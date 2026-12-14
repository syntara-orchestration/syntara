import { AppRoute } from '../../../app/AppRoute'
import { SynEmptyStateNoData } from '../../../components/states/SynEmptyStateNoData'

export function IntegrationEmptyState({ canCreate = true }: Readonly<{ canCreate?: boolean }>) {
  return (
    <SynEmptyStateNoData
      title="No integrations in this view"
      description="Select Kafka in the Integration type filter to view Kafka connections, or configure a new integration."
      buttonText={canCreate ? 'Configure integration' : undefined}
      linkTo={canCreate ? AppRoute.Configuration.Integrations.Configure : undefined}
    />
  )
}
