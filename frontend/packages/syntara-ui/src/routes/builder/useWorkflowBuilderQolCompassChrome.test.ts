import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import {
  useWorkflowBuilderQolCompassChrome,
  WORKFLOW_BUILDER_QOL_COMPASS_CLASS,
} from './useWorkflowBuilderQolCompassChrome'

const testCompassElements: HTMLDivElement[] = []

function mountTestCompass(): HTMLDivElement {
  const compass = document.createElement('div')
  compass.className = 'pf-v6-c-compass'
  document.body.append(compass)
  testCompassElements.push(compass)
  return compass
}

describe('useWorkflowBuilderQolCompassChrome', () => {
  afterEach(() => {
    for (const compass of testCompassElements) {
      compass.classList.remove(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)
      compass.remove()
    }
    testCompassElements.length = 0
  })

  it('adds compass class while enabled and removes on unmount', () => {
    const compass = mountTestCompass()

    const { unmount } = renderHook(() => useWorkflowBuilderQolCompassChrome(true))
    expect(compass.classList.contains(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)).toBe(true)

    unmount()
    expect(compass.classList.contains(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)).toBe(false)
  })

  it('does nothing when disabled', () => {
    const compass = mountTestCompass()

    renderHook(() => useWorkflowBuilderQolCompassChrome(false))
    expect(compass.classList.contains(WORKFLOW_BUILDER_QOL_COMPASS_CLASS)).toBe(false)
  })
})
