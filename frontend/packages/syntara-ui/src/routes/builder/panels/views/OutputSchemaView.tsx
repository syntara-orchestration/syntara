import { Label, TreeView, type TreeViewDataItem } from '@patternfly/react-core'
import { RhUiExternalLinkIcon } from '@patternfly/react-icons'
import { useMemo } from 'react'

import { SynButton } from '../../../../components/SynButton'
import { highlightText } from '../../../../utils/highlightText'
import styles from '../panels.module.css'
import { formatLeafValue, isExpandable, isUrlValue, toTreeItemId } from '../utils/treeHelpers'
import { getTypeLabelFromValue } from '../utils/typeLabels'

export type OutputSchemaViewProps = {
  data: Record<string, unknown> | null
  searchTerm?: string
}

function buildReadOnlyTreeData(
  data: Record<string, unknown>,
  searchTerm: string,
  parentPath: string[] = []
): TreeViewDataItem[] {
  return Object.entries(data).map(([key, value]) => {
    const currentPath = [...parentPath, key]
    const typeLabel = getTypeLabelFromValue(value)

    if (isExpandable(value)) {
      return {
        id: toTreeItemId(currentPath),
        name: (
          <Label isCompact color="grey">
            {highlightText(`${typeLabel} ${key}`, searchTerm)}
          </Label>
        ),
        defaultExpanded: true,
        children: buildReadOnlyTreeData(value, searchTerm, currentPath),
      }
    }

    const formatted = formatLeafValue(value)

    return {
      id: toTreeItemId(currentPath),
      name: (
        // eslint-disable-next-line syntara/prefer-pf-text-components, no-restricted-syntax -- span provides aria-label for tree node accessibility; PF6 has no inline text component; aria-label needed here for screen readers to announce the full tree node content
        <span aria-label={`${key}: ${formatted}, type ${typeLabel}`}>
          <Label isCompact color="grey">
            {highlightText(typeLabel, searchTerm)}
          </Label>{' '}
          {highlightText(`${key}: `, searchTerm)}
          <span className={styles.leafValue}>{highlightText(formatted, searchTerm)}</span>
        </span>
      ),
      ...(isUrlValue(value) && {
        action: (
          <SynButton
            variant="plain"
            component="a"
            href={value}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${key} in new tab`}
            size="sm"
          >
            <RhUiExternalLinkIcon />
          </SynButton>
        ),
      }),
    }
  })
}

export function OutputSchemaView({ data, searchTerm = '' }: Readonly<OutputSchemaViewProps>) {
  const treeData = useMemo(() => {
    if (!data) return []
    return buildReadOnlyTreeData(data, searchTerm)
  }, [data, searchTerm])

  if (!data) {
    return null
  }

  return <TreeView data={treeData} aria-label="Output schema" />
}
