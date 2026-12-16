import { describe, expect, it } from 'vitest'

import { resolveDescriptionOutsideFocusTarget } from './workflowDescriptionPopoverDismiss'

describe('resolveDescriptionOutsideFocusTarget', () => {
  it('returns the workflow name input when the click lands on the PF form control wrapper', () => {
    document.body.innerHTML = `
      <div data-testid="builder-workflow-name">
        <span class="pf-v6-c-form-control pf-m-resize-both">
          <input aria-label="Workflow name" value="my-workflow" />
        </span>
      </div>
    `
    const wrapper = document.querySelector('.pf-v6-c-form-control')
    expect(wrapper).toBeInstanceOf(Element)

    const resolved = resolveDescriptionOutsideFocusTarget(wrapper as Element)
    expect(resolved).toBeInstanceOf(HTMLInputElement)
    expect(resolved).toHaveAttribute('aria-label', 'Workflow name')
  })

  it('returns a focusable ancestor for direct input clicks', () => {
    document.body.innerHTML = `<input aria-label="Workflow name" />`
    const input = document.querySelector('input')
    expect(input).toBeInstanceOf(HTMLInputElement)

    expect(resolveDescriptionOutsideFocusTarget(input as Element)).toBe(input)
  })
})
