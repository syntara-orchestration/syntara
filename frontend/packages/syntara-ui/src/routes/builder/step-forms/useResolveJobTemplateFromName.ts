import { useEffect, useRef, type MutableRefObject } from 'react'
import type { UseFormGetValues, UseFormReset, UseFormSetValue } from 'react-hook-form'

import type { useAAPBrowser } from '../../../hooks/useAAPBrowser'

import {
  applyDefaultValues,
  clearJobTemplatePromptOverrides,
  resolveTemplateDefaultApplication,
} from './aapFormHelpers'
import type { AAPJobTemplateFormData } from './aapJobTemplateSchema'

type Browser = Pick<ReturnType<typeof useAAPBrowser>, 'jobTemplates' | 'loadingTemplates' | 'selectJobTemplate'>

type DetailBrowser = Pick<ReturnType<typeof useAAPBrowser>, 'loadingTemplateDetail' | 'templateDetail'>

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

/** Apply prompt-on-launch defaults when template detail loads without clobbering saved overrides. */
export function useApplyJobTemplateDetailDefaults({
  browser,
  lastTemplateIdRef,
  getValues,
  initialJobTemplateId,
  jobTemplateName,
  setValue,
}: {
  browser: DetailBrowser
  lastTemplateIdRef: MutableRefObject<number | undefined>
  getValues: UseFormGetValues<AAPJobTemplateFormData>
  initialJobTemplateId: number | undefined
  jobTemplateName: string | undefined
  setValue: UseFormSetValue<AAPJobTemplateFormData>
}): void {
  useEffect(() => {
    const detail = browser.templateDetail
    if (!detail || browser.loadingTemplateDetail) return

    const { shouldApply, templateChanged } = resolveTemplateDefaultApplication({
      detail,
      lastTemplateIdRef,
      getValues,
      initialJobTemplateId,
      jobTemplateName,
    })
    if (!shouldApply) return

    applyDefaultValues(detail, templateChanged, getValues, setValue)
    // getValues is stable from react-hook-form, no need to include in deps
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browser.loadingTemplateDetail, browser.templateDetail, initialJobTemplateId, jobTemplateName, setValue])
}
