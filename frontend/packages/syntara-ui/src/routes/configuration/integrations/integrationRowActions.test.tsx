import { IntegrationStatusEnum } from '@syntara/contracts'
import type { IntegrationsAPI } from '@syntara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { buildIntegrationRowActions } from './integrationRowActions'
import type { useIntegrationPermissions } from './useIntegrationPermissions'

vi.mock('../../../components/IconLabel', () => ({
  IconLabel: ({ children }: { children: React.ReactNode }) => children,
}))

type IntegrationRead = IntegrationsAPI.components['schemas']['IntegrationRead']
type Permissions = ReturnType<typeof useIntegrationPermissions>

const basePermissions: Permissions = {
  canCreate: true,
  canUpdate: true,
  canDelete: true,
  isLoading: false,
  tooltips: {
    create: 'No create permission',
    update: 'No update permission',
    enable: 'No enable permission',
    validate: 'No validate permission',
    delete: 'No delete permission',
  },
}

const baseIntegration: IntegrationRead = {
  id: 'integration-1',
  name: 'Primary MCP Server',
  integration_type: 'mcp_server',
  validation_status: IntegrationStatusEnum.AVAILABLE,
  enabled: true,
  scope: 'global',
  configuration: {
    integration_type: 'mcp_server',
    base_url: 'https://primary.example.com',
    discovered_tools: [],
  },
} as IntegrationRead

describe('buildIntegrationRowActions', () => {
  const validateDialog = { open: vi.fn() }
  const deleteDialog = { open: vi.fn() }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('includes edit href when update is allowed and id is present', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: basePermissions,
    })

    expect(actions.find((a) => a.key === 'edit')).toMatchObject({
      href: '/configuration/integrations/integration-1/edit',
      isAriaDisabled: false,
    })
  })

  it('disables edit without href when id is missing', () => {
    const actions = buildIntegrationRowActions(
      { ...baseIntegration, id: undefined },
      { validateDialog, deleteDialog, permissions: basePermissions }
    )

    expect(actions.find((a) => a.key === 'edit')).toMatchObject({
      href: undefined,
      isAriaDisabled: true,
    })
  })

  it('disables edit and sets update tooltip when canUpdate is false', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: { ...basePermissions, canUpdate: false },
    })

    expect(actions.find((a) => a.key === 'edit')).toMatchObject({
      href: undefined,
      isAriaDisabled: true,
      tooltipProps: { content: basePermissions.tooltips.update },
    })
  })

  it('opens validate dialog when update is allowed', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: basePermissions,
    })

    const validate = actions.find((a) => a.key === 'validate')
    validate?.onClick?.()
    expect(validateDialog.open).toHaveBeenCalledWith(baseIntegration)
  })

  it('omits validate onClick when update is denied', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: { ...basePermissions, canUpdate: false },
    })

    expect(actions.find((a) => a.key === 'validate')?.onClick).toBeUndefined()
  })

  it('includes delete for deletable integrations', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: basePermissions,
    })

    const deleteAction = actions.find((a) => a.key === 'delete')
    deleteAction?.onClick?.()
    expect(deleteDialog.open).toHaveBeenCalledWith(baseIntegration)
    expect(actions.some((a) => a.isSeparator)).toBe(true)
  })

  it('omits delete for execution plane infrastructure integrations', () => {
    const openshiftIntegration = {
      ...baseIntegration,
      integration_type: 'openshift',
      configuration: {
        integration_type: 'openshift',
        base_url: 'https://api.openshift.example.com',
      },
    } as IntegrationRead

    const actions = buildIntegrationRowActions(openshiftIntegration, {
      validateDialog,
      deleteDialog,
      permissions: basePermissions,
    })

    expect(actions.find((a) => a.key === 'delete')).toBeUndefined()
    expect(actions.some((a) => a.isSeparator)).toBe(false)
  })

  it('omits delete onClick when canDelete is false', () => {
    const actions = buildIntegrationRowActions(baseIntegration, {
      validateDialog,
      deleteDialog,
      permissions: { ...basePermissions, canDelete: false },
    })

    expect(actions.find((a) => a.key === 'delete')).toMatchObject({
      onClick: undefined,
      isAriaDisabled: true,
      tooltipProps: { content: basePermissions.tooltips.delete },
    })
  })
})
