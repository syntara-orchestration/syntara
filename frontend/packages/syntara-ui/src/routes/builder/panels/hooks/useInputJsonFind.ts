import { useMemo, useState } from 'react'

import { countJsonMatches, formatMatchStatus } from '../../../../utils/highlightText'
import type { WorkflowMetadata } from '../../types/workflowMetadata'
import { countVariablesContextMatches } from '../utils/variablesContextSearch'
import type { PanelView } from '../ViewToggle'

import type { UpstreamStepInfo } from './useUpstreamSteps'

type SectionMap = Record<string, boolean>

type SetSections = (updater: SectionMap | ((prev: SectionMap) => SectionMap)) => void

type UseInputJsonFindParams = {
  effectiveUpstream: UpstreamStepInfo[]
  mergedExecutionData: Record<string, Record<string, unknown>> | null
  expandedSections: SectionMap
  setExpandedSections: SetSections
  workflowMetadata?: WorkflowMetadata
}

/**
 * Input search shared by Schema, Table, and JSON.
 * A JSON find opens upstream sections that contain matches, including ones that
 * were collapsed, and restores the prior expansion when the find ends.
 */
export function useInputJsonFind({
  effectiveUpstream,
  mergedExecutionData,
  expandedSections,
  setExpandedSections,
  workflowMetadata,
}: UseInputJsonFindParams) {
  const [activeView, setActiveView] = useState<PanelView>('schema')
  const [searchTerm, setSearchTerm] = useState('')
  const [jsonFindBaseline, setJsonFindBaseline] = useState<SectionMap | null>(null)
  const [jsonFindOverrides, setJsonFindOverrides] = useState<SectionMap>({})

  const jsonMatchSummary = useMemo(() => {
    const sectionIds = new Set<string>()
    let count = 0
    if (!mergedExecutionData || !searchTerm.trim()) return { sectionIds, count }
    for (const node of effectiveUpstream) {
      const matches = countJsonMatches(mergedExecutionData[node.id], searchTerm)
      count += matches
      if (matches > 0) sectionIds.add(node.id)
    }
    return { sectionIds, count }
  }, [effectiveUpstream, mergedExecutionData, searchTerm])

  const inputMatchCount = useMemo(() => {
    if (!searchTerm.trim()) return 0
    const upstreamCount = jsonMatchSummary.count
    const variablesCount = countVariablesContextMatches(workflowMetadata, searchTerm)
    return upstreamCount + variablesCount
  }, [jsonMatchSummary.count, searchTerm, workflowMetadata])

  const jsonFindActive = activeView === 'json' && searchTerm.trim().length > 0

  function updateJsonFindBaseline(nextView: PanelView, nextTerm: string) {
    const active = nextView === 'json' && nextTerm.trim().length > 0
    if (active) {
      setJsonFindBaseline((prev) => prev ?? expandedSections)
      return
    }
    if (jsonFindBaseline) {
      setExpandedSections(jsonFindBaseline)
      setJsonFindBaseline(null)
      setJsonFindOverrides({})
    }
  }

  function handleSearchTermChange(nextTerm: string) {
    updateJsonFindBaseline(activeView, nextTerm)
    setSearchTerm(nextTerm)
  }

  function handleViewChange(nextView: PanelView) {
    updateJsonFindBaseline(nextView, searchTerm)
    setActiveView(nextView)
  }

  function toggleUpstreamSection(id: string, expanded: boolean) {
    if (jsonFindActive && jsonFindBaseline) {
      setJsonFindOverrides((prev) => ({ ...prev, [id]: expanded }))
      return
    }
    setExpandedSections((prev) => ({ ...prev, [id]: expanded }))
  }

  function isUpstreamSectionExpanded(id: string): boolean {
    if (!jsonFindActive || !jsonFindBaseline) return expandedSections[id] ?? false
    if (Object.hasOwn(jsonFindOverrides, id)) return Boolean(jsonFindOverrides[id])
    return Boolean(jsonFindBaseline[id]) || jsonMatchSummary.sectionIds.has(id)
  }

  return {
    activeView,
    searchTerm,
    handleSearchTermChange,
    handleViewChange,
    isUpstreamSectionExpanded,
    toggleUpstreamSection,
    jsonMatchStatus: formatMatchStatus(searchTerm, inputMatchCount),
  }
}
