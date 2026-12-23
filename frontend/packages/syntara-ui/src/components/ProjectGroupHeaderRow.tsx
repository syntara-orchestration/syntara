import { Button, Flex, FlexItem } from '@patternfly/react-core'
import { RhUiCaretDownIcon, RhUiCaretRightIcon } from '@patternfly/react-icons'
import { Td, Tr } from '@patternfly/react-table'

import groupedTableStyles from './groupedTable.module.css'

type ProjectGroupHeaderRowProps = {
  projectId: string
  projectName: string | undefined
  isCollapsed: boolean
  colSpan: number
  onToggle: () => void
}

export function ProjectGroupHeaderRow({
  projectId,
  projectName,
  isCollapsed,
  colSpan,
  onToggle,
}: Readonly<ProjectGroupHeaderRowProps>) {
  const projectLabel = projectName ?? (projectId === 'unknown' ? 'No project' : projectId)

  return (
    <Tr className={`${groupedTableStyles.groupHeader} ${groupedTableStyles.groupHeaderButtonToggle}`}>
      <Td colSpan={colSpan}>
        <Button variant="plain" onClick={onToggle} aria-expanded={!isCollapsed} aria-label={projectLabel}>
          <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
            <FlexItem>{isCollapsed ? <RhUiCaretRightIcon /> : <RhUiCaretDownIcon />}</FlexItem>
            <FlexItem>
              <strong>{projectLabel}</strong>
            </FlexItem>
          </Flex>
        </Button>
      </Td>
    </Tr>
  )
}
