import { StackItem, Title } from '@patternfly/react-core'

import { SynPage, SynPageBody } from '../../../components/layout/SynPage'
import { SynReactFlowViewportGuard } from '../../../components/layout/SynReactFlowViewportGuard'
import styles from '../BuilderContent.module.css'
import { BuilderReadOnlyBanner } from '../BuilderReadOnlyBanner'
import { BuilderWorkflowPageHeader } from '../BuilderWorkflowPageHeader'
import { SaveBeforeViewDialog } from '../SaveBeforeViewDialog'
import { ValidationBanner } from '../ValidationBanner'

import { BuilderContentCanvasStack } from './BuilderContentCanvasStack'
import { BuilderContentSynPageColumns } from './BuilderContentSynPageColumns'
import type { BuilderContentSynPageProps } from './builderContentSynPageTypes'
import { BuilderDialogs } from './BuilderDialogs'
import { UnsavedStepEditorDialog } from './UnsavedStepEditorDialog'

export type { BuilderContentSynPageProps } from './builderContentSynPageTypes'

export function BuilderContentSynPage(props: BuilderContentSynPageProps) {
  const {
    isWorkflowBuilderQolEnabled,
    builderPageHeaderProps,
    openPublishDialog,
    builderPermissions,
    isBuiltin,
    canvasState,
    stepEditorState,
    dispatch,
    handleNavigateToStep,
    versionPanel,
    workflowName,
    dialogProps,
    conflictDialogProps,
    unsavedStepEditorDialogOpen,
    pendingDuplicateNavigation,
    handleSaveBeforeDuplicateNavigation,
    handleNavigateWithoutSaving,
    handleCancelDuplicateNavigation,
    ...canvasAndColumnsProps
  } = props

  const canvasStack = (
    <BuilderContentCanvasStack
      versionPanel={versionPanel}
      builderPermissions={builderPermissions}
      canvasState={canvasState}
      {...canvasAndColumnsProps}
    />
  )

  const builderPage = (
    <SynPage hasGutter={!isWorkflowBuilderQolEnabled}>
      <SynReactFlowViewportGuard
        hasGutter={!isWorkflowBuilderQolEnabled}
        contentClassName={isWorkflowBuilderQolEnabled ? styles.qolViewportGuardContent : undefined}
      >
        {isWorkflowBuilderQolEnabled ? (
          <BuilderWorkflowPageHeader {...builderPageHeaderProps} />
        ) : (
          <StackItem>
            <BuilderWorkflowPageHeader {...builderPageHeaderProps} />
          </StackItem>
        )}
        <BuilderReadOnlyBanner
          canEdit={builderPermissions.canEdit}
          isLoading={builderPermissions.isLoading}
          isBuiltin={isBuiltin}
        />
        <ValidationBanner
          errors={canvasState.validationErrors}
          dismissed={canvasState.validationBannerDismissed}
          source={canvasState.validationSource ?? 'verify'}
          dispatch={dispatch}
          onNavigateToStep={handleNavigateToStep}
        />
        <SynPageBody className={isWorkflowBuilderQolEnabled ? styles.qolPageBody : styles.filledMinHeight}>
          <BuilderContentSynPageColumns
            isWorkflowBuilderQolEnabled={isWorkflowBuilderQolEnabled}
            builderPageHeaderProps={builderPageHeaderProps}
            openPublishDialog={openPublishDialog}
            builderPermissions={builderPermissions}
            versionPanel={versionPanel}
            stepEditorState={stepEditorState}
            canvasStack={canvasStack}
            dispatch={dispatch}
            handleNavigateToStep={handleNavigateToStep}
            workflowName={workflowName}
            {...canvasAndColumnsProps}
          />
        </SynPageBody>
      </SynReactFlowViewportGuard>

      <BuilderDialogs
        {...dialogProps}
        canRun={builderPermissions.canRun}
        runTooltip={builderPermissions.tooltips.run}
        conflictDialogProps={conflictDialogProps}
      />
      <UnsavedStepEditorDialog
        isOpen={unsavedStepEditorDialogOpen}
        onClose={() => dispatch({ type: 'SET_UNSAVED_STEP_EDITOR_DIALOG', payload: false })}
      />
      <SaveBeforeViewDialog
        isOpen={pendingDuplicateNavigation !== null}
        onSave={handleSaveBeforeDuplicateNavigation}
        onViewWithoutSaving={handleNavigateWithoutSaving}
        onCancel={handleCancelDuplicateNavigation}
        title="Save changes before opening the duplicated workflow?"
        bodyText="Opening the duplicated workflow will exit the editor view and will permanently delete all recent unsaved progress on your current workflow. Please save your work before leaving."
        buttonLabel="Open without saving"
      />
    </SynPage>
  )

  if (!isWorkflowBuilderQolEnabled) {
    return builderPage
  }

  // Compass SynPageHeader (visible h1) returns for version view and live run; only add a
  // screen-reader h1 when that header is hidden so the page keeps a single page-level heading.
  const compassHeaderHidden = !builderPageHeaderProps.isViewingVersion && !builderPageHeaderProps.isLiveRunActive

  return (
    <div className={styles.qolBuilderShell} data-workflow-builder-qol>
      {compassHeaderHidden ? (
        <Title headingLevel="h1" className="pf-v6-u-screen-reader">
          {workflowName}
        </Title>
      ) : null}
      {builderPage}
    </div>
  )
}
