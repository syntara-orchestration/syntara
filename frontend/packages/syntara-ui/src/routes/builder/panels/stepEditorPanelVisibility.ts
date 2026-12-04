import type { StepEditorSectionLayout } from './stepEditorSectionLayout'

export type StepEditorPanelVisibility = {
  isSplitLayout: boolean
  mountInputSection: boolean
  mountParamsSection: boolean
  mountOutputSection: boolean
  isInputSectionVisible: boolean
  isParamsSectionVisible: boolean
  isOutputSectionVisible: boolean
  showInputParamsDivider: boolean
  showParamsOutputDivider: boolean
}

export function getStepEditorPanelVisibility(
  showInputPanel: boolean,
  sectionLayout: StepEditorSectionLayout
): StepEditorPanelVisibility {
  const isSplitLayout = sectionLayout === 'split'
  const isInputSectionVisible = showInputPanel && (isSplitLayout || sectionLayout === 'input')
  const isParamsSectionVisible = isSplitLayout || sectionLayout === 'parameters'
  const isOutputSectionVisible = isSplitLayout || sectionLayout === 'output'

  return {
    isSplitLayout,
    mountInputSection: showInputPanel,
    mountParamsSection: true,
    mountOutputSection: true,
    isInputSectionVisible,
    isParamsSectionVisible,
    isOutputSectionVisible,
    showInputParamsDivider: false,
    showParamsOutputDivider: false,
  }
}

export function withResizablePanelDividers(
  visibility: StepEditorPanelVisibility,
  isStepEditorPanelLayoutEnabled: boolean
): StepEditorPanelVisibility {
  if (!isStepEditorPanelLayoutEnabled) {
    return visibility
  }

  return {
    ...visibility,
    showInputParamsDivider:
      visibility.isSplitLayout && visibility.isInputSectionVisible && visibility.isParamsSectionVisible,
    showParamsOutputDivider:
      visibility.isSplitLayout && visibility.isParamsSectionVisible && visibility.isOutputSectionVisible,
  }
}
