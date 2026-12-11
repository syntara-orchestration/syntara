import type { ComponentType } from 'react'

import type { StepTypeDefinition } from './registry/StepRegistry'

export type AddStepSearchItem = {
  /** Registry id of the type or subtype (unique across the registry). */
  id: string
  label: string
  description?: string
  icon: ComponentType
  kind: 'type' | 'subtype'
  stepTypeId: string
  subtypeId: string | null
  /** Hierarchy path for nested results, e.g. `Action › Python Script`. */
  breadcrumb?: string
}

/** Stable display order: explicit `order`, otherwise declaration index. */
export function sortStepOptionsByOrder<T extends { order?: number }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.order ?? a.index) - (b.item.order ?? b.index))
    .map(({ item }) => item)
}

/**
 * Flattens available step types and subtypes into searchable documents.
 * Matches displayed names only (label); callers run fuzzy search on `label`.
 */
export function buildAddStepSearchItems(stepTypes: readonly StepTypeDefinition[]): AddStepSearchItem[] {
  const items: AddStepSearchItem[] = []

  for (const stepType of stepTypes) {
    items.push({
      id: stepType.id,
      label: stepType.label,
      description: stepType.description,
      icon: stepType.icon,
      kind: 'type',
      stepTypeId: stepType.id,
      subtypeId: null,
    })

    if (!stepType.subtypes?.length) {
      continue
    }

    for (const subtype of sortStepOptionsByOrder(stepType.subtypes)) {
      items.push({
        id: subtype.id,
        label: subtype.label,
        description: subtype.description,
        icon: subtype.icon,
        kind: 'subtype',
        stepTypeId: stepType.id,
        subtypeId: subtype.id,
        breadcrumb: `${stepType.label} › ${subtype.label}`,
      })
    }
  }

  return items
}
