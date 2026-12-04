import { DescriptionList, StackItem, Title } from '@patternfly/react-core'
import { RhUiWarningIcon } from '@patternfly/react-icons'
import type { IntegrationsAPI } from '@syntara/contracts'

import { SynDetail } from '../../../components/details/SynDetail'
import { SynLabel } from '../../../components/labels/SynLabel'

import styles from './IntegrationDetail.module.css'

type IntegrationRead = IntegrationsAPI.components['schemas']['IntegrationRead']

export function SecuritySection({ configuration }: Readonly<{ configuration: IntegrationRead['configuration'] }>) {
  if (!configuration || !('allow_http' in configuration) || !('insecure_skip_tls_verify' in configuration)) {
    return null
  }

  const httpsLabel =
    configuration.integration_type === 'mcp_server' ? 'HTTPS only; loopback HTTP allowed' : 'HTTPS only'

  return (
    <StackItem>
      <Title headingLevel="h2" size="lg">
        Security
      </Title>
      <DescriptionList isHorizontal className={styles.securityDetails}>
        <SynDetail label="HTTP connections">
          {configuration.allow_http ? (
            <SynLabel variant="outline" status="warning" icon={<RhUiWarningIcon />}>
              HTTP allowed
            </SynLabel>
          ) : (
            httpsLabel
          )}
        </SynDetail>
        <SynDetail label="TLS certificate verification">
          {configuration.insecure_skip_tls_verify ? (
            <SynLabel variant="outline" status="warning" icon={<RhUiWarningIcon />}>
              TLS verification disabled
            </SynLabel>
          ) : (
            'Enabled'
          )}
        </SynDetail>
      </DescriptionList>
    </StackItem>
  )
}
