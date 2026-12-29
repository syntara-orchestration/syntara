import Fuse from 'fuse.js'
import type { ComponentType } from 'react'

import type { StepTypeDefinition } from './registry/StepRegistry'

/** Queries at or below this length use substring/prefix matching instead of fuzzy. */
const ADD_STEP_SHORT_QUERY_MAX_LENGTH = 3

export type AddStepSearchItem = {
  /** Registry id of the type or subtype (unique across the registry). */
  id: string
  label: string
  description?: string
  icon: ComponentType
  kind: 'type' | 'subtype'
  stepTypeId: string
  subtypeId: string | null
  /** Parent category label for subtype results (used as group headings). */
  parentLabel?: string
  /** Hierarchy path for nested results, e.g. `Action › Python Script`. */
  breadcrumb?: string
  /** Lowercased bag of label, parent label, and aliases used for matching. */
  searchText: string
}

export type AddStepSearchResultGroup =
  | {
      kind: 'group'
      stepTypeId: string
      heading: string
      items: AddStepSearchItem[]
    }
  | {
      kind: 'item'
      item: AddStepSearchItem
    }

/** Stable display order: explicit `order`, otherwise declaration index. */
export function sortStepOptionsByOrder<T extends { order?: number }>(items: readonly T[]): T[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (a.item.order ?? a.index) - (b.item.order ?? b.index))
    .map(({ item }) => item)
}

function buildSearchText(parts: Array<string | readonly string[] | undefined>): string {
  return parts
    .flatMap((part) => {
      if (part == null) {
        return []
      }
      return typeof part === 'string' ? [part] : [...part]
    })
    .join(' ')
    .trim()
}

/**
 * Flattens available step types and subtypes into searchable documents.
 * `searchText` includes displayed names plus registry keywords/aliases.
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
      searchText: buildSearchText([stepType.label, stepType.keywords]),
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
        parentLabel: stepType.label,
        breadcrumb: `${stepType.label} › ${subtype.label}`,
        searchText: buildSearchText([subtype.label, stepType.label, subtype.keywords]),
      })
    }
  }

  return items
}

function searchCorpus(item: AddStepSearchItem): string {
  return `${item.label} ${item.searchText}`
}

/** Lowercase alphanumeric tokens; treats hyphens/punctuation as separators. */
function tokenize(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** Joined tokens for exact-name ranking (e.g. `wait.` and `REST API` → comparable forms). */
function normalizeSearchKey(value: string): string {
  return tokenize(value).join(' ')
}

function matchesStrictToken(corpus: string, query: string): boolean {
  return tokenize(corpus).some((token) => token.includes(query))
}

function matchesSingleLetterOnLabels(item: AddStepSearchItem, query: string): boolean {
  // Prefer labels over keyword aliases so "p" hits Python without matching "pause".
  const labelCorpus = [item.label, item.parentLabel].filter(Boolean).join(' ')
  return tokenize(labelCorpus).some((token) => token.startsWith(query))
}

function createLabelFuse(items: readonly AddStepSearchItem[]) {
  return new Fuse([...items], {
    keys: ['label'],
    threshold: 0.4,
    ignoreLocation: true,
  })
}

function itemMatchesShortQueryPart(item: AddStepSearchItem, part: string): boolean {
  if (part.length === 1) {
    return matchesSingleLetterOnLabels(item, part)
  }
  return matchesStrictToken(searchCorpus(item), part)
}

function itemHasExactCorpusSubstring(item: AddStepSearchItem, part: string): boolean {
  return searchCorpus(item).toLowerCase().includes(part)
}

/** Typo-tolerant label hits must be near a label token's length (avoids javascript→script). */
function itemHasSimilarLengthLabelToken(item: AddStepSearchItem, part: string): boolean {
  return tokenize(item.label).some((token) => Math.abs(token.length - part.length) <= 2)
}

/**
 * Lower is better: exact label, then label-token hit, then label substring, then alias/fuzzy.
 * Query punctuation/separators are normalized the same way as label tokens.
 */
function rankMatch(item: AddStepSearchItem, query: string): number {
  const queryParts = tokenize(query)
  if (queryParts.length === 0) {
    return 0
  }
  const labelKey = normalizeSearchKey(item.label)
  const queryKey = queryParts.join(' ')
  if (labelKey === queryKey) {
    return 0
  }
  const labelTokens = tokenize(item.label)
  if (labelTokens.some((token) => queryParts.includes(token))) {
    return 1
  }
  const labelLower = item.label.toLowerCase()
  if (queryParts.some((part) => labelLower.includes(part))) {
    return 2
  }
  return 3
}

function sortByMatchRank(items: readonly AddStepSearchItem[], query: string): AddStepSearchItem[] {
  return items
    .map((item, index) => ({ item, index, rank: rankMatch(item, query) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item)
}

/**
 * Filters search documents. Short single-token queries use strict token matching;
 * longer terms keep Fuse typo tolerance against one shared corpus index. Multi-word
 * queries require every token to match. Exact step-name matches are ranked ahead of
 * fuzzy/alias hits.
 */
export function filterAddStepSearchItems(items: readonly AddStepSearchItem[], query: string): AddStepSearchItem[] {
  const trimmed = query.trim()
  if (!trimmed) {
    return [...items]
  }

  // Normalize separators/trailing punctuation the same way labels are tokenized, without
  // changing the text shown in the search field.
  const parts = tokenize(trimmed)
  if (parts.length === 0) {
    return []
  }

  const needsFuse = parts.some((part) => part.length > ADD_STEP_SHORT_QUERY_MAX_LENGTH)
  // Typo tolerance applies to displayed labels only; aliases require an exact substring.
  const labelFuse = needsFuse ? createLabelFuse(items) : null

  let candidates = [...items]
  for (const part of parts) {
    if (part.length <= ADD_STEP_SHORT_QUERY_MAX_LENGTH) {
      candidates = candidates.filter((item) => itemMatchesShortQueryPart(item, part))
      continue
    }
    if (!labelFuse) {
      continue
    }
    const labelHitIds = new Set(labelFuse.search(part).map((result) => result.item.id))
    candidates = candidates.filter(
      (item) =>
        itemHasExactCorpusSubstring(item, part) ||
        (labelHitIds.has(item.id) && itemHasSimilarLengthLabelToken(item, part))
    )
  }

  return sortByMatchRank(candidates, trimmed)
}

type SearchResultBucket = { typeItem?: AddStepSearchItem; subtypes: AddStepSearchItem[] }

function bucketSearchResultsByType(results: readonly AddStepSearchItem[]) {
  const order: string[] = []
  const byType = new Map<string, SearchResultBucket>()

  for (const item of results) {
    if (!byType.has(item.stepTypeId)) {
      order.push(item.stepTypeId)
      byType.set(item.stepTypeId, { subtypes: [] })
    }
    const bucket = byType.get(item.stepTypeId)
    if (!bucket) {
      continue
    }
    if (item.kind === 'type') {
      bucket.typeItem = item
    } else {
      bucket.subtypes.push(item)
    }
  }

  return { order, byType }
}

function buildGroupForBucket(
  stepTypeId: string,
  bucket: SearchResultBucket,
  query: string,
  availableItems: readonly AddStepSearchItem[]
): AddStepSearchResultGroup | null {
  if (bucket.subtypes.length > 0) {
    const heading = bucket.typeItem?.label ?? bucket.subtypes[0]?.parentLabel ?? bucket.subtypes[0]?.label
    return {
      kind: 'group',
      stepTypeId,
      heading,
      items: sortByMatchRank(bucket.subtypes, query),
    }
  }
  if (!bucket.typeItem) {
    return null
  }
  const categorySubtypes = availableItems.filter((item) => item.stepTypeId === stepTypeId && item.kind === 'subtype')
  if (categorySubtypes.length > 0) {
    return {
      kind: 'group',
      stepTypeId,
      heading: bucket.typeItem.label,
      items: sortByMatchRank(categorySubtypes, query),
    }
  }
  return { kind: 'item', item: bucket.typeItem }
}

/**
 * Groups subtype hits under their category heading; standalone type hits stay full-width cards.
 * When a category matches via a category-wide alias but no subtypes matched, expand all of that
 * category's subtypes from `availableItems` (already context-filtered) under a static heading.
 * Within a group, exact step-name matches stay ahead of weaker fuzzy/alias hits.
 */
export function groupAddStepSearchResults(
  results: readonly AddStepSearchItem[],
  query = '',
  availableItems: readonly AddStepSearchItem[] = results
): AddStepSearchResultGroup[] {
  const { order, byType } = bucketSearchResultsByType(results)
  const groups: AddStepSearchResultGroup[] = []
  for (const stepTypeId of order) {
    const bucket = byType.get(stepTypeId)
    if (!bucket) {
      continue
    }
    const group = buildGroupForBucket(stepTypeId, bucket, query, availableItems)
    if (group) {
      groups.push(group)
    }
  }
  return groups
}

export function countSelectableSearchResults(groups: readonly AddStepSearchResultGroup[]): number {
  return groups.reduce((total, group) => {
    if (group.kind === 'group') {
      return total + group.items.length
    }
    return total + 1
  }, 0)
}

/** Resolves a selectable card from grouped or standalone results (includes expanded children). */
export function findSelectableSearchItem(
  groups: readonly AddStepSearchResultGroup[],
  resultId: string
): AddStepSearchItem | undefined {
  for (const group of groups) {
    if (group.kind === 'item') {
      if (group.item.id === resultId) {
        return group.item
      }
      continue
    }
    const match = group.items.find((item) => item.id === resultId)
    if (match) {
      return match
    }
  }
  return undefined
}
