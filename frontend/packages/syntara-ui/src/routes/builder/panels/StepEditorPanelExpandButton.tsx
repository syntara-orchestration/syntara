import { Button, Icon, Tooltip } from '@patternfly/react-core'
import { RhUiCompressArrowsIcon, RhUiExpandArrowsIcon } from '@patternfly/react-icons'
import { useState } from 'react'

import {
  STEP_EDITOR_SECTION_ACTION_LABELS,
  type StepEditorSectionKey,
  type StepEditorSectionLayout,
} from './stepEditorSectionLayout'

type StepEditorPanelExpandButtonProps = {
  section: StepEditorSectionKey
  sectionLayout: StepEditorSectionLayout
  onSectionLayoutChange: (layout: StepEditorSectionLayout) => void
}

export function StepEditorPanelExpandButton({
  section,
  sectionLayout,
  onSectionLayoutChange,
}: Readonly<StepEditorPanelExpandButtonProps>) {
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const [tooltipContent, setTooltipContent] = useState('')

  const isExpanded = sectionLayout === section
  const actionLabel = isExpanded
    ? STEP_EDITOR_SECTION_ACTION_LABELS[section].restore
    : STEP_EDITOR_SECTION_ACTION_LABELS[section].expand
  const LayoutIcon = isExpanded ? RhUiCompressArrowsIcon : RhUiExpandArrowsIcon

  function openTooltip() {
    setTooltipContent(actionLabel)
    setTooltipOpen(true)
  }

  function closeTooltip() {
    setTooltipOpen(false)
  }

  function handleClick() {
    closeTooltip()
    onSectionLayoutChange(isExpanded ? 'split' : section)
  }

  return (
    <Tooltip content={tooltipContent} trigger="manual" isVisible={tooltipOpen}>
      <Button
        size="sm"
        variant="plain"
        aria-label={actionLabel}
        aria-pressed={isExpanded}
        onMouseEnter={openTooltip}
        onMouseLeave={closeTooltip}
        onFocus={openTooltip}
        onBlur={closeTooltip}
        onPointerDown={closeTooltip}
        onClick={handleClick}
        icon={
          <Icon isInline>
            <LayoutIcon />
          </Icon>
        }
      />
    </Tooltip>
  )
}
