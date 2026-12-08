import { useLayoutEffect } from 'react'

/** Applied to the same node as AppShell `.compass` / `.pf-v6-c-compass`; see `AppShell.module.css`. */
export const WORKFLOW_BUILDER_QOL_COMPASS_CLASS = 'syn-workflow-builder-qol-compass'

/** Clears CompassContent glass padding while QoL builder is mounted (selector: `.compass.syn-…`). */
export function useWorkflowBuilderQolCompassChrome(enabled: boolean): void {
  useLayoutEffect(() => {
    if (!enabled) return undefined

    const compass = document.querySelector('.pf-v6-c-compass')
    if (compass == null) return undefined

    compass.classList.add(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)
    return () => {
      compass.classList.remove(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)
    }
  }, [enabled])
}
