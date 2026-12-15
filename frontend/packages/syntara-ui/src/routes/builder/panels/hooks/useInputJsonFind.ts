import { getNodeOutputSchema } from '@syntara/contracts'
import { useMemo, useState } from 'react'

import { countJsonMatches, formatMatchStatus } from '../../../../utils/highlightText'
import type { WorkflowMetadata } from '../../types/workflowMetadata'
import { countInputSchemaPreviewMatches } from '../utils/inputSchemaPreviewSearch'
import { countPanelViewMatches } from '../utils/panelViewSearch'
import { getTriggerInputSchemaFields } from '../utils/triggerSchemaUtils'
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
  triggers: { id: string; parameters?: Record<string, unknown> }[] | undefined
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
  triggers,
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

  const viewMatchBySection = useMemo(() => {
    const byId: Record<string, number> = {}
    if (!searchTerm.trim()) return byId
    for (const node of effectiveUpstream) {
      const executionPayload = mergedExecutionData?.[node.id]
      let matches = 0
      if (executionPayload) {
        matches = countPanelViewMatches(executionPayload, searchTerm, activeView, 'input')
      } else {
        const previewFields =
          getNodeOutputSchema(node.type) ?? getTriggerInputSchemaFields(node.id, triggers) ?? undefined
        if (previewFields) {
          matches = countInputSchemaPreviewMatches(previewFields, searchTerm, activeView)
        }
      }
      if (matches > 0) byId[node.id] = matches
    }
    return byId
  }, [activeView, effectiveUpstream, mergedExecutionData, searchTerm, triggers])

  const variablesMatchCount = useMemo(
    () => countVariablesContextMatches(workflowMetadata, searchTerm),
    [searchTerm, workflowMetadata]
  )

  const inputMatchCount = useMemo(() => {
    if (!searchTerm.trim()) return 0
    const upstreamCount = Object.values(viewMatchBySection).reduce((sum, n) => sum + n, 0)
    return upstreamCount + variablesMatchCount
  }, [searchTerm, variablesMatchCount, viewMatchBySection])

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
    getUpstreamSectionMatchCount: (id: string) => viewMatchBySection[id] ?? 0,
    variablesSectionMatchCount: variablesMatchCount,
  }
}
