import { describe, expect, it } from 'vitest'

import { RegistryStepId } from '../../constants/registryStepIds'
import type { NodeKind } from '../../hooks/useStepTypesQuery'

import {
  STEP_TYPE_NO_PROJECT_TOOLTIP,
  STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP,
  filterRestrictedEntries,
  gatePaletteEntries,
  gatePaletteEntry,
} from './stepTypePaletteGating'

function kind(overrides: Partial<NodeKind> & { kind: string }): NodeKind {
  return {
    category: 'action',
    can_write: true,
    blocked_by: null,
    ...overrides,
  }
}

function registry(...entries: NodeKind[]): ReadonlyMap<string, NodeKind> {
  return new Map(entries.map((entry) => [entry.kind, entry]))
}

const allKinds = registry(
  kind({ kind: 'script_python' }),
  kind({ kind: 'http_request' }),
  kind({ kind: 'agentic' }),
  kind({ kind: 'approval' }),
  kind({ kind: 'condition', category: 'flow_control' }),
  kind({ kind: 'converge', category: 'flow_control' }),
  kind({ kind: 'loop', category: 'flow_control' }),
  kind({ kind: 'switch', category: 'flow_control' }),
  kind({ kind: 'wait', category: 'flow_control' }),
  kind({ kind: 'manual_trigger', category: 'trigger' }),
  kind({ kind: 'scheduled_trigger', category: 'trigger' })
)

const scriptDeny = {
  kind: 'script_python',
  label: 'Python Script',
} as const

describe('gatePaletteEntry', () => {
  it('resolves the step type a leaf palette entry creates', () => {
    expect(gatePaletteEntry({ id: RegistryStepId.ACTION_API }, allKinds)).toEqual({
      kind: 'http_request',
      isBlocked: false,
      blockedBy: null,
      restrictedCount: 0,
    })
  })

  it('marks a kind the caller may not write as blocked but visible', () => {
    const kinds = registry(kind({ kind: 'script_python', can_write: false, blocked_by: scriptDeny }))

    expect(gatePaletteEntry({ id: RegistryStepId.ACTION_SCRIPT_PYTHON }, kinds)).toEqual({
      kind: 'script_python',
      isBlocked: true,
      blockedBy: scriptDeny,
      restrictedCount: 1,
    })
  })

  it('treats a container entry as ungated while any subtype is usable', () => {
    const kinds = registry(kind({ kind: 'script_python' }), kind({ kind: 'http_request', can_write: false }))

    expect(
      gatePaletteEntry(
        {
          id: RegistryStepId.ACTION,
          subtypes: [{ id: RegistryStepId.ACTION_SCRIPT_PYTHON }, { id: RegistryStepId.ACTION_API }],
        },
        kinds
      )
    ).toEqual({ kind: null, isBlocked: false, blockedBy: null, restrictedCount: 1 })
  })

  it('marks a container as restricted when every subtype is blocked', () => {
    const kinds = registry(
      kind({ kind: 'script_python', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'http_request', can_write: false, blocked_by: scriptDeny })
    )

    expect(
      gatePaletteEntry(
        {
          id: RegistryStepId.ACTION,
          subtypes: [{ id: RegistryStepId.ACTION_SCRIPT_PYTHON }, { id: RegistryStepId.ACTION_API }],
        },
        kinds
      )
    ).toEqual({ kind: null, isBlocked: true, blockedBy: null, restrictedCount: 2 })
  })

  it('leaves entries with no backend kind untouched', () => {
    expect(gatePaletteEntry({ id: RegistryStepId.GENERIC }, allKinds)).toEqual({
      kind: null,
      isBlocked: false,
      blockedBy: null,
      restrictedCount: 0,
    })
  })

  it('fails closed when the permissions are unavailable', () => {
    expect(gatePaletteEntry({ id: RegistryStepId.ACTION_SCRIPT_PYTHON }, allKinds, true)).toEqual({
      kind: null,
      isBlocked: true,
      blockedBy: null,
      restrictedCount: 0,
    })
  })
})

describe('gatePaletteEntries', () => {
  const entries = [
    { id: RegistryStepId.ACTION_SCRIPT_PYTHON },
    { id: RegistryStepId.ACTION_API },
    { id: RegistryStepId.AGENT },
  ]

  it('keeps every entry visible and preserves display order', () => {
    const kinds = registry(
      kind({ kind: 'script_python' }),
      kind({ kind: 'http_request', can_write: false, blocked_by: scriptDeny }),
      kind({ kind: 'agentic' })
    )

    expect(gatePaletteEntries(entries, kinds).map((entry) => entry.id)).toEqual([
      RegistryStepId.ACTION_SCRIPT_PYTHON,
      RegistryStepId.ACTION_API,
      RegistryStepId.AGENT,
    ])
  })

  it.each([true, false, undefined])('shows scope-aware copy on a blocked entry (project-scoped: %s)', (scope) => {
    const kinds = registry(
      kind({ kind: 'script_python', can_write: false, blocked_by: { ...scriptDeny, is_project_scoped: scope } }),
      kind({ kind: 'http_request' }),
      kind({ kind: 'agentic' })
    )

    const gated = gatePaletteEntries(entries, kinds)

    expect(gated[0]).toMatchObject({
      isDisabled: true,
      restrictionTooltip: scope
        ? "Your assigned policies don't allow you to write one or more steps in this project."
        : "Your assigned policies don't allow you to write one or more steps.",
    })
    expect(gated[1].isDisabled).toBeUndefined()
  })

  it('disables every entry when the permissions are unavailable', () => {
    const gated = gatePaletteEntries(entries, new Map(), true)

    expect(gated).toHaveLength(entries.length)
    for (const entry of gated) {
      expect(entry.isDisabled).toBe(true)
      expect(entry.restrictionTooltip).toBe(STEP_TYPE_PERMISSIONS_UNAVAILABLE_TOOLTIP)
    }
  })

  it('uses the given tooltip when failing closed for another reason, such as no project', () => {
    const gated = gatePaletteEntries(entries, new Map(), true, STEP_TYPE_NO_PROJECT_TOOLTIP)

    for (const entry of gated) {
      expect(entry.isDisabled).toBe(true)
      expect(entry.restrictionTooltip).toBe(STEP_TYPE_NO_PROJECT_TOOLTIP)
    }
  })

  it('renders entries unchanged when nothing is blocked', () => {
    const gated = gatePaletteEntries(entries, allKinds)
    expect(gated.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id))
    expect(gated.every((entry) => entry.isDisabled !== true)).toBe(true)
  })
})

describe('filterRestrictedEntries', () => {
  const gated = [
    { id: 'script_python', isDisabled: true, restrictedCount: 1 },
    { id: 'http_request', restrictedCount: 0 },
    { id: 'agentic', isDisabled: true, restrictedCount: 1 },
  ]

  it('hides restricted entries by default and counts them', () => {
    const { entries, restrictedCount } = filterRestrictedEntries(gated, false)

    expect(entries.map((entry) => entry.id)).toEqual(['http_request'])
    expect(restrictedCount).toBe(2)
  })

  it('keeps restricted entries in display order when revealed', () => {
    const { entries, restrictedCount } = filterRestrictedEntries(gated, true)

    expect(entries.map((entry) => entry.id)).toEqual(['script_python', 'http_request', 'agentic'])
    expect(restrictedCount).toBe(2)
  })

  it('reports no restricted entries when nothing is blocked', () => {
    const entry = { id: 'script_python', restrictedCount: 0 }
    expect(filterRestrictedEntries([entry], false)).toEqual({
      entries: [entry],
      restrictedCount: 0,
    })
  })
})
