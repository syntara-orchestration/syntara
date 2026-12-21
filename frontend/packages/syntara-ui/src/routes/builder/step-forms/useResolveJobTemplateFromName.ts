import { useEffect, useRef, type MutableRefObject } from 'react'
import type { UseFormGetValues, UseFormReset, UseFormSetValue } from 'react-hook-form'

import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'

import { clearJobTemplatePromptOverrides } from './aapFormHelpers'
import type { AAPJobTemplateFormData } from './aapJobTemplateSchema'

type Browser = Pick<ReturnType<typeof useAAPBrowser>, 'jobTemplates' | 'loadingTemplates' | 'selectJobTemplate'>

type Params = {
  browser: Browser
  expressionMode: boolean
  jobTemplateId: number | undefined
  jobTemplateName: string | undefined
  initialJobTemplateId: number | undefined
  getValues: UseFormGetValues<AAPJobTemplateFormData>
  reset: UseFormReset<AAPJobTemplateFormData>
  setValue: UseFormSetValue<AAPJobTemplateFormData>
  lastTemplateIdRef: MutableRefObject<number | undefined>
}

/** Resolve job_template_id from job_template_name after import or when a stale id no longer matches the name. */
export function useResolveJobTemplateFromName({
  browser,
  expressionMode,
  jobTemplateId,
  jobTemplateName,
  initialJobTemplateId,
  getValues,
  reset,
  setValue,
  lastTemplateIdRef,
}: Params): void {
  const { jobTemplates, loadingTemplates, selectJobTemplate } = browser

  useEffect(() => {
    if (expressionMode || loadingTemplates || !jobTemplateName) return

    const match = jobTemplates.find((template) => template.name === jobTemplateName)
    if (!match) {
      if (jobTemplateId != null) {
        const templateForId = jobTemplates.find((template) => template.id === jobTemplateId)
        if (templateForId && templateForId.name !== jobTemplateName) {
          clearJobTemplatePromptOverrides(getValues, reset)
          setValue('job_template_id', undefined)
        }
      }
      return
    }

    if (jobTemplateId === match.id) {
      if (initialJobTemplateId == null) {
        lastTemplateIdRef.current = match.id
      }
      return
    }

    if (jobTemplateId != null) {
      clearJobTemplatePromptOverrides(getValues, reset)
    }
    if (lastTemplateIdRef.current === undefined && initialJobTemplateId == null) {
      lastTemplateIdRef.current = match.id
    }
    setValue('job_template_id', match.id)
    selectJobTemplate(match.id)
  }, [
    expressionMode,
    getValues,
    initialJobTemplateId,
    jobTemplateId,
    jobTemplateName,
    jobTemplates,
    lastTemplateIdRef,
    loadingTemplates,
    reset,
    selectJobTemplate,
    setValue,
  ])
}

export function useJobTemplateLastIdRef(initialJobTemplateId: number | undefined) {
  return useRef<number | undefined>(initialJobTemplateId)
}
