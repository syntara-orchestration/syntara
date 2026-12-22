import { describe, expect, it, vi } from 'vitest'

import {
  buildAddStepSearchItems,
  countSelectableSearchResults,
  filterAddStepSearchItems,
  findSelectableSearchItem,
  groupAddStepSearchResults,
  sortStepOptionsByOrder,
} from './buildAddStepSearchItems'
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
    const items = buildAddStepSearchItems([
      makeStep({ id: 'agent', label: 'Task Agent', description: 'Run an agent', keywords: ['ai', 'llm'] }),
    ])

    expect(items).toEqual([
      {
        id: 'agent',
        label: 'Task Agent',
        description: 'Run an agent',
        icon: Icon,
        kind: 'type',
        stepTypeId: 'agent',
        subtypeId: null,
        searchText: 'Task Agent ai llm',
      },
    ])
  })

  it('flattens subtypes with hierarchy breadcrumbs, parent labels, and keywords', () => {
    const items = buildAddStepSearchItems([
      makeStep({
        id: 'action',
        label: 'Action',
        keywords: ['script', 'api'],
        subtypes: [
          { id: 'action-api', label: 'REST API', icon: Icon, order: 2, keywords: ['rest', 'api', 'http'] },
          { id: 'action-python', label: 'Python Script', icon: Icon, order: 1, keywords: ['python', 'py'] },
        ],
      }),
    ])

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({ id: 'action', kind: 'type', label: 'Action', searchText: 'Action script api' })
    expect(items[1]).toMatchObject({
      id: 'action-python',
      kind: 'subtype',
      label: 'Python Script',
      stepTypeId: 'action',
      subtypeId: 'action-python',
      parentLabel: 'Action',
      breadcrumb: 'Action › Python Script',
      searchText: 'Python Script Action python py',
    })
    expect(items[2]).toMatchObject({
      id: 'action-api',
      kind: 'subtype',
      label: 'REST API',
      breadcrumb: 'Action › REST API',
      searchText: 'REST API Action rest api http',
    })
  })

  it('returns an empty list when there are no step types', () => {
    expect(buildAddStepSearchItems([])).toEqual([])
  })
})

describe('filterAddStepSearchItems', () => {
  const items = buildAddStepSearchItems([
    makeStep({
      id: 'action',
      label: 'Action',
      keywords: ['script', 'api', 'http', 'python'],
      subtypes: [
        { id: 'action-python', label: 'Python Script', icon: Icon, keywords: ['python', 'py', 'script'] },
        { id: 'action-api', label: 'REST API', icon: Icon, keywords: ['rest', 'api', 'http'] },
      ],
    }),
    makeStep({
      id: 'approval',
      label: 'Approval',
      keywords: ['approve', 'review', 'gate'],
    }),
    makeStep({
      id: 'logic',
      label: 'Logic',
      subtypes: [{ id: 'logic-wait', label: 'Wait', icon: Icon, keywords: ['wait', 'delay', 'pause'] }],
    }),
    makeStep({
      id: 'aap',
      label: 'AAP Execution',
      keywords: ['ansible', 'aap'],
      subtypes: [
        {
          id: 'aap-job',
          label: 'Launch AAP job template',
          icon: Icon,
          keywords: ['ansible', 'aap', 'job', 'template'],
        },
      ],
    }),
  ])

  it('matches aliases such as http on REST API', () => {
    const results = filterAddStepSearchItems(items, 'http')
    expect(results.map((item) => item.id)).toEqual(expect.arrayContaining(['action', 'action-api']))
    expect(results.map((item) => item.id)).not.toContain('action-python')
  })

  it('matches category plus step name queries like action python', () => {
    const results = filterAddStepSearchItems(items, 'action python')
    expect(results.map((item) => item.id)).toEqual(expect.arrayContaining(['action', 'action-python']))
    expect(results.map((item) => item.id)).not.toContain('action-api')
  })

  it('keeps typo tolerance for longer terms', () => {
    const results = filterAddStepSearchItems(items, 'pythn')
    expect(results.map((item) => item.id)).toEqual(expect.arrayContaining(['action-python']))
  })

  it('is stricter for short queries like api', () => {
    const results = filterAddStepSearchItems(items, 'api')
    expect(results.map((item) => item.id)).toEqual(expect.arrayContaining(['action', 'action-api']))
    expect(results.map((item) => item.id)).not.toContain('approval')
    expect(results.map((item) => item.id)).not.toContain('logic-wait')
  })

  it('matches ansible on AAP templates', () => {
    const results = filterAddStepSearchItems(items, 'ansible')
    expect(results.map((item) => item.id)).toEqual(expect.arrayContaining(['aap', 'aap-job']))
  })

  it('ranks exact step names ahead of weaker fuzzy or alias matches', () => {
    const rankedItems = buildAddStepSearchItems([
      makeStep({
        id: 'logic',
        label: 'Logic',
        keywords: ['wait', 'switch'],
        subtypes: [
          { id: 'logic-switch', label: 'Switch', icon: Icon, keywords: ['switch', 'case', 'waitish'] },
          { id: 'logic-wait', label: 'Wait', icon: Icon, keywords: ['wait', 'delay'] },
        ],
      }),
    ])

    const results = filterAddStepSearchItems(rankedItems, 'wait')
    const ids = results.map((item) => item.id)
    expect(ids.indexOf('logic-wait')).toBeLessThan(ids.indexOf('logic-switch'))

    const grouped = groupAddStepSearchResults(results, 'wait')
    expect(grouped[0]).toMatchObject({ kind: 'group', heading: 'Logic' })
    if (grouped[0]?.kind === 'group') {
      expect(grouped[0].items.map((item) => item.id)[0]).toBe('logic-wait')
    }
  })

  it('normalizes trailing punctuation and separators in the query', () => {
    const scheduleItems = buildAddStepSearchItems([
      makeStep({
        id: 'trigger',
        label: 'Triggers',
        subtypes: [{ id: 'trigger-schedule', label: 'Schedule trigger', icon: Icon, keywords: ['schedule', 'cron'] }],
      }),
    ])
    expect(filterAddStepSearchItems(scheduleItems, 'cron,').map((item) => item.id)).toContain('trigger-schedule')
    expect(filterAddStepSearchItems(items, 'rest-api').map((item) => item.id)).toContain('action-api')

    const rankedItems = buildAddStepSearchItems([
      makeStep({
        id: 'logic',
        label: 'Logic',
        subtypes: [
          { id: 'logic-switch', label: 'Switch', icon: Icon, keywords: ['switch', 'case', 'waitish'] },
          { id: 'logic-wait', label: 'Wait', icon: Icon, keywords: ['wait', 'delay'] },
        ],
      }),
    ])
    const dotted = filterAddStepSearchItems(rankedItems, 'wait.')
    expect(dotted.map((item) => item.id).indexOf('logic-wait')).toBeLessThan(
      dotted.map((item) => item.id).indexOf('logic-switch')
    )
  })

  it('keeps typo tolerance, short-query strictness, and unsupported javascript after normalization', () => {
    expect(filterAddStepSearchItems(items, 'pythn').map((item) => item.id)).toContain('action-python')
    expect(filterAddStepSearchItems(items, 'http').map((item) => item.id)).toContain('action-api')
    expect(filterAddStepSearchItems(items, 'api').map((item) => item.id)).not.toContain('approval')
    expect(filterAddStepSearchItems(items, 'javascript').map((item) => item.id)).not.toContain('action-python')
  })
})

describe('groupAddStepSearchResults', () => {
  it('groups subtypes under a category heading and leaves standalone types full width', () => {
    const items = buildAddStepSearchItems([
      makeStep({
        id: 'aap',
        label: 'AAP Execution',
        subtypes: [
          { id: 'aap-job', label: 'Launch AAP job template', icon: Icon },
          { id: 'aap-workflow', label: 'Launch AAP workflow template', icon: Icon },
        ],
      }),
      makeStep({ id: 'approval', label: 'Approval' }),
    ])

    const groups = groupAddStepSearchResults(items)
    expect(groups).toEqual([
      {
        kind: 'group',
        stepTypeId: 'aap',
        heading: 'AAP Execution',
        items: [items[1], items[2]],
      },
      {
        kind: 'item',
        item: items[3],
      },
    ])
    expect(countSelectableSearchResults(groups)).toBe(3)
  })

  it('keeps a leaf category as a standalone card when it has no subtypes', () => {
    const typeOnly = buildAddStepSearchItems([makeStep({ id: 'approval', label: 'Approval' })])

    expect(groupAddStepSearchResults(typeOnly)).toEqual([{ kind: 'item', item: typeOnly[0] }])
  })

  it('expands a category-wide alias into all available subtypes under a heading', () => {
    const available = buildAddStepSearchItems([
      makeStep({
        id: 'trigger',
        label: 'Triggers',
        keywords: ['begin', 'start'],
        subtypes: [
          { id: 'trigger-manual', label: 'Manual trigger', icon: Icon, keywords: ['manual'] },
          { id: 'trigger-schedule', label: 'Schedule trigger', icon: Icon, keywords: ['schedule'] },
        ],
      }),
    ])
    const typeOnly = available.filter((item) => item.kind === 'type')

    const groups = groupAddStepSearchResults(typeOnly, 'begin', available)
    expect(groups).toEqual([
      {
        kind: 'group',
        stepTypeId: 'trigger',
        heading: 'Triggers',
        items: [available[1], available[2]],
      },
    ])
  })
})

describe('findSelectableSearchItem', () => {
  it('finds expanded category children that were not in the original filter hits', () => {
    const available = buildAddStepSearchItems([
      makeStep({
        id: 'trigger',
        label: 'Triggers',
        keywords: ['begin'],
        subtypes: [{ id: 'trigger-manual', label: 'Manual trigger', icon: Icon }],
      }),
    ])
    const groups = groupAddStepSearchResults(
      available.filter((item) => item.kind === 'type'),
      'begin',
      available
    )

    expect(findSelectableSearchItem(groups, 'trigger-manual')).toMatchObject({
      id: 'trigger-manual',
      kind: 'subtype',
    })
  })
})

describe('sortStepOptionsByOrder', () => {
  it('orders by explicit order then declaration index', () => {
    const sorted = sortStepOptionsByOrder([{ id: 'c', order: 2 }, { id: 'a' }, { id: 'b', order: 1 }])

    expect(sorted.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })
})
