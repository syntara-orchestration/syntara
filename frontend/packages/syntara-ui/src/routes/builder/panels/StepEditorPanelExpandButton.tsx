import { Icon, Tooltip } from '@patternfly/react-core'
import { RhUiCompressArrowsIcon, RhUiExpandArrowsIcon } from '@patternfly/react-icons'

import { SynButton } from '../../../components/SynButton'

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

/**
 * Toggles between split layout and a single expanded section. Expanded state is
 * communicated with the changing action label (Expand vs Restore), not aria-pressed.
 */
export function StepEditorPanelExpandButton({
  section,
  sectionLayout,
  onSectionLayoutChange,
}: Readonly<StepEditorPanelExpandButtonProps>) {
  const isExpanded = sectionLayout === section
  const actionLabel = isExpanded
    ? STEP_EDITOR_SECTION_ACTION_LABELS[section].restore
    : STEP_EDITOR_SECTION_ACTION_LABELS[section].expand
  const LayoutIcon = isExpanded ? RhUiCompressArrowsIcon : RhUiExpandArrowsIcon

  function handleClick() {
    onSectionLayoutChange(isExpanded ? 'split' : section)
  }

  return (
    <Tooltip content={actionLabel} position="top-end" enableFlip={false}>
      <SynButton
        size="sm"
        variant="plain"
        aria-label={actionLabel}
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
