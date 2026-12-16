import { countTextMatches } from '../../../../utils/highlightText'
import type { PanelView } from '../ViewToggle'

import type { PreviewFieldDef } from './effectiveOutputSchema'
import { getTypeLabel } from './typeLabels'

/**
 * Counts matches in a field and its children, mirroring what InputSchemaPreview
 * highlights for that field (name, type label, description — see PreviewField).
 */
function countFieldMatches(field: PreviewFieldDef, searchTerm: string): number {
  const typeLabel = getTypeLabel(field.type)
  let total = countTextMatches(field.name, searchTerm)
  total += countTextMatches(typeLabel, searchTerm)
  if (field.description) {
    total += countTextMatches(field.description, searchTerm)
  }
  if (field.children) {
    for (const child of field.children) {
      total += countFieldMatches(child, searchTerm)
    }
  }
  return total
}

/**
 * Counts matches shown in the expected-schema preview. InputSchemaPreview renders
 * the same tree for the schema and table panel views, so both count the same way;
 * JSON find intentionally ignores preview-only content. The term is trimmed to
 * match the normalization InputSchemaPreview applies before filtering/highlighting.
 */
export function countInputSchemaPreviewMatches(fields: PreviewFieldDef[], searchTerm: string, view: PanelView): number {
  const trimmedSearchTerm = searchTerm.trim()
  if (!trimmedSearchTerm || view === 'json' || fields.length === 0) return 0
  return fields.reduce((sum, field) => sum + countFieldMatches(field, trimmedSearchTerm), 0)
}
