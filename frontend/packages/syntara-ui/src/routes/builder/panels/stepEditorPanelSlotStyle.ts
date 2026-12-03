import type { CSSProperties } from 'react'

export function getStepEditorPanelSlotStyle(
  isStepEditorPanelLayoutEnabled: boolean,
  isSplitLayout: boolean,
  widthPercent: number | undefined
): CSSProperties {
  if (!isStepEditorPanelLayoutEnabled) {
    return {
      flexBasis: `${widthPercent ?? 33.3}%`,
      minWidth: 0,
    }
  }

  if (!isSplitLayout) {
    return {
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: '100%',
      width: '100%',
      minWidth: 0,
      maxWidth: '100%',
    }
  }

  return {
    flexGrow: 0,
    flexShrink: 1,
    flexBasis: `${widthPercent ?? 33.3}%`,
    minWidth: 0,
    maxWidth: '100%',
  }
}
