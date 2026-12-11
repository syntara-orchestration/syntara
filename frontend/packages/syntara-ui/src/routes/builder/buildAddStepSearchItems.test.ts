import { describe, expect, it, vi } from 'vitest'

import { buildAddStepSearchItems, sortStepOptionsByOrder } from './buildAddStepSearchItems'
import type { StepTypeDefinition } from './registry/StepRegistry'

const Icon = () => null

function makeStep(partial: Partial<StepTypeDefinition> & Pick<StepTypeDefinition, 'id' | 'label'>): StepTypeDefinition {
  return {
    icon: Icon,
    formComponent: () => null,
    onSubmit: vi.fn(),
    ...partial,
  }
}

describe('buildAddStepSearchItems', () => {
  it('includes step types without subtypes', () => {
    const items = buildAddStepSearchItems([makeStep({ id: 'agent', label: 'Task Agent', description: 'Run an agent' })])

    expect(items).toEqual([
      {
        id: 'agent',
        label: 'Task Agent',
        description: 'Run an agent',
        icon: Icon,
        kind: 'type',
        stepTypeId: 'agent',
        subtypeId: null,
      },
    ])
  })

  it('flattens subtypes with hierarchy breadcrumbs and respects order', () => {
    const items = buildAddStepSearchItems([
      makeStep({
        id: 'action',
        label: 'Action',
        subtypes: [
          { id: 'action-api', label: 'REST API', icon: Icon, order: 2 },
          { id: 'action-python', label: 'Python Script', icon: Icon, order: 1 },
        ],
      }),
    ])

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({ id: 'action', kind: 'type', label: 'Action' })
    expect(items[1]).toMatchObject({
      id: 'action-python',
      kind: 'subtype',
      label: 'Python Script',
      stepTypeId: 'action',
      subtypeId: 'action-python',
      breadcrumb: 'Action › Python Script',
    })
    expect(items[2]).toMatchObject({
      id: 'action-api',
      kind: 'subtype',
      label: 'REST API',
      breadcrumb: 'Action › REST API',
    })
  })

  it('returns an empty list when there are no step types', () => {
    expect(buildAddStepSearchItems([])).toEqual([])
  })
})

describe('sortStepOptionsByOrder', () => {
  it('orders by explicit order then declaration index', () => {
    const sorted = sortStepOptionsByOrder([{ id: 'c', order: 2 }, { id: 'a' }, { id: 'b', order: 1 }])

    expect(sorted.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })
})
