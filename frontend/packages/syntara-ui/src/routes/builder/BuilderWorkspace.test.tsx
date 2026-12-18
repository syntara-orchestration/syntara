import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BuilderWorkspace } from './BuilderWorkspace'

vi.mock('./BuilderFlow', () => ({
  BuilderFlow: () => <button type="button">View Wait</button>,
}))
vi.mock('./VersionInfoCard', () => ({ VersionInfoCard: () => null }))
vi.mock('./components/BuilderSidePanels', () => ({ BuilderSidePanels: () => null }))
vi.mock('./components/VersionHistorySidePanel', () => ({ VersionHistorySidePanel: () => null }))
vi.mock('./components/ExecutionDetailsPanelWrapper', () => ({ ExecutionDetailsPanelWrapper: () => null }))
vi.mock('../executions/ApprovalSidePanel', () => ({ ApprovalSidePanel: () => null }))
vi.mock('./hooks/useWorkflowMetadata', () => ({ useWorkflowMetadata: () => undefined }))
vi.mock('./components/StepEditorOverlay', () => ({
  StepEditorOverlay: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <button type="button">Close</button> : null),
}))

function renderWorkspace(isStepEditorOpen: boolean) {
  const session = {
    builderPermissions: { canEdit: false, canCreate: false, tooltips: { edit: '', create: '' } },
    stepTypePermissions: { canAuthor: false },
    workflowPermissionChecks: { canEdit: true, canCreate: false, tooltips: { create: '' } },
    executionsQuery: { data: undefined },
    isStepEditorOpen,
    isAddStepPanelOpen: false,
    hasNoWorkflowSteps: false,
    store: { markDirty: vi.fn() },
    state: {},
  }
  const workspace = { showCanvas: true, showMostRecentRunPanelInEditor: false }
  const versionPanel = { isViewingVersion: false, isVersionViewPending: false, versionSidePanel: {} }
  return render(
    <BuilderWorkspace
      workflow={undefined}
      workflowId="workflow-1"
      isNew={false}
      session={session as never}
      workspace={workspace as never}
      versionPanel={versionPanel as never}
      autoSubmitRef={{ current: null }}
    />
  )
}

describe('BuilderWorkspace', () => {
  it('keeps the canvas reachable while no step editor covers it', () => {
    renderWorkspace(false)

    expect(screen.getByRole('button', { name: 'View Wait' }).matches('[inert] *')).toBe(false)
  })

  it('takes the covered canvas out of keyboard and screen reader reach while a step editor is open', () => {
    renderWorkspace(true)

    expect(screen.getByRole('button', { name: 'View Wait' }).matches('[inert] *')).toBe(true)
    expect(screen.getByRole('button', { name: 'Close' }).matches('[inert] *')).toBe(false)
  })
})
