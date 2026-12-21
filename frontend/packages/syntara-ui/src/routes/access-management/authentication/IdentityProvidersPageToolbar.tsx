import { RhUiAddIcon } from '@patternfly/react-icons'

import { AppRoute } from '../../../app/AppRoute'
import { DisabledWithTooltip } from '../../../components/DisabledWithTooltip'
import { SynButton } from '../../../components/SynButton'
import { SynLink } from '../../../components/SynLink'

import type { useIdentityProviderPermissions } from './useIdentityProviderPermissions'

type IdentityProviderPermissions = ReturnType<typeof useIdentityProviderPermissions>

export function AddProviderButton({ permissions }: Readonly<{ permissions: IdentityProviderPermissions }>) {
  return (
    <DisabledWithTooltip isDisabled={!permissions.canCreate} content={permissions.tooltips.create}>
      {permissions.canCreate ? (
        <SynLink
          to={AppRoute.SystemAdministration.Authentication.AddIdentityProvider}
          variant="primary"
          icon={<RhUiAddIcon />}
        >
          Add OIDC provider
        </SynLink>
      ) : (
        <SynButton variant="primary" icon={<RhUiAddIcon />} isAriaDisabled>
          Add OIDC provider
        </SynButton>
      )}
    </DisabledWithTooltip>
  )
}

type IdentityProvidersPageToolbarProps = {
  permissions: IdentityProviderPermissions
  showAapButton: boolean
  onAapSetup: () => void
}

/** Page-header actions for the identity providers list (Credentials-style header toolbar). */
export function IdentityProvidersPageToolbar({
  permissions,
  showAapButton,
  onAapSetup,
}: Readonly<IdentityProvidersPageToolbarProps>) {
  return (
    <>
      {showAapButton && (
        <DisabledWithTooltip isDisabled={!permissions.canCreate} content={permissions.tooltips.create}>
          <SynButton
            variant="secondary"
            isAriaDisabled={!permissions.canCreate}
            onClick={permissions.canCreate ? onAapSetup : undefined}
          >
            Add Ansible Automation Platform
          </SynButton>
        </DisabledWithTooltip>
      )}
      <AddProviderButton permissions={permissions} />
    </>
  )
}
