import type { OutputFieldDef } from '@syntara/contracts'

import { countTextMatches } from '../../../../utils/highlightText'
import type { PanelView } from '../ViewToggle'

import { getTypeLabel } from './typeLabels'

function walkSchemaViewMatches(field: OutputFieldDef, searchTerm: string): number {
  const typeLabel = getTypeLabel(field.type)
  let total = countTextMatches(field.name, searchTerm)
  total += countTextMatches(typeLabel, searchTerm)
  if (field.description) {
    total += countTextMatches(field.description, searchTerm)
  }
  for (const child of field.children ?? []) {
    total += walkSchemaViewMatches(child, searchTerm)
  }
  return total
}

function walkTableViewMatches(field: OutputFieldDef, searchTerm: string): number {
  let total = countTextMatches(field.name, searchTerm)
  for (const child of field.children ?? []) {
    total += walkTableViewMatches(child, searchTerm)
  }
  return total
}

/**
 * Counts matches shown in the expected-schema preview for the active panel view.
 * JSON find intentionally ignores preview-only content.
 */
export function countInputSchemaPreviewMatches(
  fields: OutputFieldDef[],
  searchTerm: string,
  view: PanelView
): number {
  if (!searchTerm.trim() || view === 'json' || fields.length === 0) return 0
  if (view === 'table') {
    return fields.reduce((sum, field) => sum + walkTableViewMatches(field, searchTerm), 0)
  }
  return fields.reduce((sum, field) => sum + walkSchemaViewMatches(field, searchTerm), 0)
}
