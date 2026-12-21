import {
  DescriptionList,
  DescriptionListDescription,
  DescriptionListGroup,
  DescriptionListTerm,
  Flex,
  FlexItem,
  Label,
} from '@patternfly/react-core'
import type { IdentityProvidersAPI } from '@syntara/contracts'
import type { ReactNode } from 'react'

import { DateCell } from '../../../../components/table/DateCell'

import { IdpTypeKey } from './idpTypePresets'

type ProviderData = IdentityProvidersAPI.components['schemas']['IdentityProviderRead']
type ProviderConfig = NonNullable<ProviderData['configuration']>

function DetailField({
  label,
  children,
  'data-testid': testId,
}: Readonly<{ label: string; children: ReactNode; 'data-testid'?: string }>) {
  return (
    <DescriptionListGroup data-testid={testId}>
      <DescriptionListTerm>{label}</DescriptionListTerm>
      <DescriptionListDescription>{children}</DescriptionListDescription>
    </DescriptionListGroup>
  )
}

function AapRoleMappingField({ config }: Readonly<{ config: ProviderConfig }>) {
  if (config.idp_type !== IdpTypeKey.AAP) return null
  const enabled = config.aap_role_mapping_enabled ?? false
  return (
    <DetailField label="AAP role mapping" data-testid="aap-role-mapping-field">
      <Label color={enabled ? 'blue' : 'grey'} isCompact>
        {enabled ? 'Enabled' : 'Disabled'}
      </Label>
    </DetailField>
  )
}

export function IdentityProviderProviderDetailsContent({ provider }: Readonly<{ provider: ProviderData }>) {
  const config = provider.configuration
  if (!config) return null

  const allowAllAuthenticated = config.allow_all_authenticated ?? false

  return (
    <DescriptionList isHorizontal isCompact>
      <DetailField label="Issuer URL">{config.issuer_url ?? '-'}</DetailField>
      <DetailField label="Client ID">{config.client_id ?? '-'}</DetailField>
      <DetailField label="Scopes">
        <Flex gap={{ default: 'gapSm' }} flexWrap={{ default: 'wrap' }}>
          {(config.scopes ?? '')
            .split(/\s+/)
            .filter(Boolean)
            .map((scope) => (
              <FlexItem key={scope}>
                <Label variant="outline" isCompact>
                  {scope}
                </Label>
              </FlexItem>
            ))}
        </Flex>
      </DetailField>
      <DetailField label="Auto-discovery">
        <Label color={config.auto_discovery ? 'blue' : 'grey'} isCompact>
          {config.auto_discovery ? 'Enabled' : 'Disabled'}
        </Label>
      </DetailField>
      <DetailField label="Allow all authenticated" data-testid="allow-all-authenticated-field">
        <Label color={allowAllAuthenticated ? 'blue' : 'grey'} isCompact>
          {allowAllAuthenticated ? 'Enabled' : 'Disabled'}
        </Label>
      </DetailField>
      <AapRoleMappingField config={config} />
      {!config.auto_discovery && (
        <>
          {config.authorization_endpoint && (
            <DetailField label="Authorization endpoint">{config.authorization_endpoint}</DetailField>
          )}
          {config.token_endpoint && <DetailField label="Token endpoint">{config.token_endpoint}</DetailField>}
          {config.jwks_uri && <DetailField label="JWKS URI">{config.jwks_uri}</DetailField>}
          {config.userinfo_endpoint && <DetailField label="Userinfo endpoint">{config.userinfo_endpoint}</DetailField>}
        </>
      )}
      <DetailField label="Created">
        <DateCell dateString={provider.created_at} />
      </DetailField>
      <DetailField label="Last updated">
        <DateCell dateString={provider.updated_at} />
      </DetailField>
    </DescriptionList>
  )
}
