import { countJsonMatches, countTextMatches } from '../../../../utils/highlightText'
import type { PanelView } from '../ViewToggle'

import { toSafeString } from './tableHelpers'
import { formatLeafValue, isExpandable } from './treeHelpers'
import { getTypeLabelFromValue } from './typeLabels'

function walkOutputSchema(data: Record<string, unknown>, searchTerm: string): number {
  let total = 0
  for (const [key, value] of Object.entries(data)) {
    const typeLabel = getTypeLabelFromValue(value)
    if (isExpandable(value)) {
      total += countTextMatches(`${typeLabel} ${key}`, searchTerm)
      total += walkOutputSchema(value, searchTerm)
    } else {
      const formatted = formatLeafValue(value)
      total += countTextMatches(typeLabel, searchTerm)
      total += countTextMatches(`${key}: `, searchTerm)
      total += countTextMatches(formatted, searchTerm)
    }
  }
  return total
}

function walkInputSchema(data: Record<string, unknown>, searchTerm: string): number {
  let total = 0
  for (const [key, value] of Object.entries(data)) {
    const typeLabel = getTypeLabelFromValue(value)
    if (isExpandable(value)) {
      total += countTextMatches(`${typeLabel} ${key}`, searchTerm)
      total += walkInputSchema(value, searchTerm)
    } else {
      const secondary = formatLeafValue(value)
      total += countTextMatches(`${typeLabel} ${key}`, searchTerm)
      total += countTextMatches(secondary, searchTerm)
    }
  }
  return total
}

function countTableViewMatches(data: Record<string, unknown> | Record<string, unknown>[], searchTerm: string): number {
  const rowArray = Array.isArray(data) ? data : [data]
  const columnSet = new Set<string>()
  for (const row of rowArray) {
    for (const key of Object.keys(row)) {
      columnSet.add(key)
    }
  }
  const columns = [...columnSet]
  let total = 0
  for (const col of columns) {
    total += countTextMatches(col, searchTerm)
  }
  for (const row of rowArray) {
    for (const col of columns) {
      total += countTextMatches(toSafeString(row[col]), searchTerm)
    }
  }
  return total
}

export type PanelSearchVariant = 'input' | 'output'

/**
 * Counts find matches using the same strings highlighted in the active panel view.
 */
export function countPanelViewMatches(
  data: Record<string, unknown> | null | undefined,
  searchTerm: string,
  view: PanelView,
  variant: PanelSearchVariant
): number {
  if (!data || !searchTerm.trim()) return 0
  switch (view) {
    case 'json':
      return countJsonMatches(data, searchTerm)
    case 'schema':
      return variant === 'input' ? walkInputSchema(data, searchTerm) : walkOutputSchema(data, searchTerm)
    case 'table':
      return countTableViewMatches(data, searchTerm)
    default: {
      const _exhaustive: never = view
      return _exhaustive
    }
  }
}
