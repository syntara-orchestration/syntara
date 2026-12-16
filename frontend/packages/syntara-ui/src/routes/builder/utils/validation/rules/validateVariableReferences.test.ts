import { ActivityTypeEnum, EdgeHandleEnum, TriggerTypeEnum, type Activity } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import type { EdgeConnection } from '../../../types/edge'
import type { ValidationContext } from '../types'

import { validateVariableReferences } from './validateVariableReferences'

function makeActivity(overrides: Partial<Activity> & { id: string; type: string }): Activity {
  return { parameters: {}, name: overrides.name ?? overrides.id, ...overrides }
}

function makeTriggerWithInputs(fields: string[]): Activity {
  const properties: Record<string, { type: string }> = {}
  for (const f of fields) {
    properties[f] = { type: 'string' }
  }
  return makeActivity({
    id: 'trigger-0',
    type: 'manual',
    parameters: { input_schema: { type: 'object', properties } },
  })
}

describe('validateVariableReferences', () => {
  describe('Kafka envelope and payload schema', () => {
    const kafka = makeActivity({
      id: 'kafka',
      type: TriggerTypeEnum.EVENT_SUBSCRIBE,
      parameters: {
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            order_id: { type: 'string' },
            customer: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' } } },
          },
        },
      },
    })
    it.each(['payload.order_id', 'payload.customer.name', 'metadata.topic', 'original', 'envelope_version'])(
      'accepts trigger.%s',
      (path) => {
        const step = makeActivity({ id: 'step', type: 'script', parameters: { code: `echo \${trigger.${path}}` } })
        expect(validateVariableReferences([step], [], { triggers: [kafka] })).toEqual([])
      }
    )
    it.each(['order_id', 'payload.missing', 'payload.customer.missing'])('rejects trigger.%s', (path) => {
      const step = makeActivity({ id: 'step', type: 'script', parameters: { code: `echo \${trigger.${path}}` } })
      expect(validateVariableReferences([step], [], { triggers: [kafka] })).toHaveLength(1)
    })
    it('allows an unconstrained payload when schema is omitted', () => {
      const step = makeActivity({ id: 'step', type: 'script', parameters: { code: '${trigger.payload.anything}' } })
      expect(validateVariableReferences([step], [], { triggers: [{ ...kafka, parameters: {} }] })).toEqual([])
    })
    it.each([
      { schema: { properties: {} }, path: 'other', allowed: true },
      { schema: { properties: {}, additionalProperties: true }, path: 'other', allowed: true },
      { schema: { properties: {}, additionalProperties: false }, path: 'other', allowed: false },
      { schema: { additionalProperties: false }, path: 'other', allowed: false },
      { schema: { additionalProperties: true }, path: 'other.nested', allowed: true },
      { schema: { additionalProperties: {} }, path: 'other.nested', allowed: true },
      {
        schema: {
          properties: {},
          additionalProperties: { properties: { name: { type: 'string' } }, additionalProperties: false },
        },
        path: 'other.name',
        allowed: true,
      },
      {
        schema: {
          properties: {},
          additionalProperties: { properties: { name: { type: 'string' } }, additionalProperties: false },
        },
        path: 'other.missing',
        allowed: false,
      },
      {
        schema: { properties: { customer: { properties: { name: { type: 'string' } } } } },
        path: 'customer.other',
        allowed: true,
      },
      { schema: { properties: { forbidden: false } }, path: 'forbidden', allowed: false },
    ])('validates payload.$path against additional properties ($allowed)', ({ schema, path, allowed }) => {
      const step = makeActivity({
        id: 'step',
        type: 'script',
        parameters: { code: `echo \${trigger.payload.${path}}` },
      })
      const trigger = { ...kafka, parameters: { input_schema: { type: 'object', ...schema } } }
      expect(validateVariableReferences([step], [], { triggers: [trigger] })).toHaveLength(allowed ? 0 : 1)
    })
    it('keeps manual fields available in mixed-trigger workflows', () => {
      const step = makeActivity({ id: 'step', type: 'script', parameters: { code: '${trigger.order_id}' } })
      expect(
        validateVariableReferences([step], [], { triggers: [kafka, makeTriggerWithInputs(['order_id'])] })
      ).toEqual([])
    })
  })

  describe('unknown names (same rule as missing nodes)', () => {
    it.each(['input', 'inputs', 'variables'])(
      'errors on ${%s.*} when no node has that id, even if the field exists on the trigger schema',
      (namespace) => {
        const activities: Activity[] = [
          makeActivity({
            id: 'task-1',
            type: 'script_python',
            parameters: { code: `echo \${${namespace}.username}` },
          }),
        ]
        const context: ValidationContext = { triggers: [makeTriggerWithInputs(['username'])] }

        const errors = validateVariableReferences(activities, [], context)
        expect(errors).toHaveLength(1)
        expect(errors[0].severity).toBe('error')
        expect(errors[0].nodeId).toBe('task-1')
        expect(errors[0].message).toContain(`"${namespace}" does not exist`)
        expect(errors[0].message).not.toContain('supported namespace')
      }
    )

    it('errors on a bare ${input} reference when no node is named input', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${input}' } }),
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['foo'])] }

      const errors = validateVariableReferences(activities, [], context)
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('"input" does not exist')
    })

    it.each(['input', 'inputs', 'variables'])('accepts ${%s.stdout} when a node is actually named %s', (namespace) => {
      const activities: Activity[] = [
        makeActivity({ id: namespace, type: 'script_python', parameters: { code: 'echo hello' } }),
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: `\${${namespace}.stdout}` } }),
      ]
      const edges: EdgeConnection[] = [{ id: 'e1', source: namespace, target: 'task-1' }]

      expect(validateVariableReferences(activities, edges)).toEqual([])
    })
  })

  describe('workflow namespace treated as ordinary node reference', () => {
    it('errors on ${workflow.*} when no node or trigger has that id', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: 'echo ${workflow.username}' },
        }),
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['username'])] }

      const errors = validateVariableReferences(activities, [], context)
      expect(errors).toHaveLength(1)
      expect(errors[0].severity).toBe('error')
      expect(errors[0].nodeId).toBe('task-1')
      expect(errors[0].message).toContain('"workflow" does not exist')
    })

    it('accepts ${workflow.output} when a node is actually named workflow (parity with backend node refs)', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'workflow', type: 'script_python', parameters: { code: 'echo hello' } }),
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${workflow.output}' } }),
      ]
      const edges: EdgeConnection[] = [{ id: 'e1', source: 'workflow', target: 'task-1' }]

      expect(validateVariableReferences(activities, edges)).toEqual([])
    })

    it('accepts ${workflow.username} when a trigger is actually named workflow', () => {
      const trigger = makeActivity({ id: 'workflow', type: 'manual_trigger', parameters: {} })
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${workflow.username}' } }),
      ]
      const edges: EdgeConnection[] = [{ id: 'e1', source: 'workflow', target: 'task-1' }]
      const context: ValidationContext = { triggers: [trigger] }

      expect(validateVariableReferences(activities, edges, context)).toEqual([])
    })
  })

  describe('node references (AC2)', () => {
    it('returns no warnings when referencing an existing upstream node', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'gather', type: 'script_python', parameters: { code: 'echo hello' } }),
        makeActivity({ id: 'process', type: 'script_python', parameters: { code: '${gather.stdout}' } }),
      ]
      const edges: EdgeConnection[] = [{ id: 'e1', source: 'gather', target: 'process' }]

      const warnings = validateVariableReferences(activities, edges)
      expect(warnings).toEqual([])
    })

    it('returns warning when referencing a non-existent node', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${missing_node.stdout}' } }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toHaveLength(1)
      expect(warnings[0].severity).toBe('error')
      expect(warnings[0].nodeId).toBe('task-1')
      expect(warnings[0].message).toContain('missing_node')
      expect(warnings[0].message).toContain('does not exist')
      expect(warnings[0].suggestion).toContain('typos')
    })

    it('returns warning when referencing a node that is not upstream', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-a', type: 'script_python', parameters: { code: 'echo a' } }),
        makeActivity({ id: 'task-b', type: 'script_python', parameters: { code: '${task-a.stdout}' } }),
      ]
      const edges: EdgeConnection[] = []

      const warnings = validateVariableReferences(activities, edges)
      expect(warnings).toHaveLength(1)
      expect(warnings[0].message).toContain('not upstream')
    })

    it('validates transitive upstream references', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'step-1', type: 'script_python', parameters: { code: 'echo 1' } }),
        makeActivity({ id: 'step-2', type: 'script_python', parameters: { code: 'echo 2' } }),
        makeActivity({ id: 'step-3', type: 'script_python', parameters: { code: '${step-1.output}' } }),
      ]
      const edges: EdgeConnection[] = [
        { id: 'e1', source: 'step-1', target: 'step-2' },
        { id: 'e2', source: 'step-2', target: 'step-3' },
      ]

      const warnings = validateVariableReferences(activities, edges)
      expect(warnings).toEqual([])
    })
  })

  describe('warning format (AC3)', () => {
    it('includes affected node ID in warning', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'my-node', type: 'script_python', parameters: { code: '${nonexistent.out}' } }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings[0].nodeId).toBe('my-node')
    })

    it('includes the invalid reference in the message', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${bad_ref.field}' } }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings[0].message).toContain('bad_ref.field')
    })

    it('includes a suggestion in the warning', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${nowhere.out}' } }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings[0].suggestion).toBeTruthy()
    })

    it('uses activity name in message when available', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          name: 'Gather Data',
          type: 'script_python',
          parameters: { code: '${missing.out}' },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings[0].message).toContain('Gather Data')
    })
  })

  describe('severity (AC4)', () => {
    it('all issues have severity "error"', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: '${missing.out} ${input.bad}' },
        }),
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['good'])] }

      const warnings = validateVariableReferences(activities, [], context)
      expect(warnings.length).toBeGreaterThan(0)
      for (const w of warnings) {
        expect(w.severity).toBe('error')
      }
    })
  })

  describe('skipped namespaces', () => {
    it('does not error for ${workflow_context.*} references', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: '${workflow_context.some_field}' },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toEqual([])
    })
  })

  describe('loop references', () => {
    it('accepts loop.item in a loop body', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'loop-1', type: 'loop', parameters: { type: 'for_each', items: '${trigger.items}' } }),
        makeActivity({ id: 'condition-1', type: 'condition', parameters: { condition: '${loop.item} == 2' } }),
      ]
      const edges: EdgeConnection[] = [
        { id: 'e1', source: 'loop-1', target: 'condition-1', sourceHandle: EdgeHandleEnum.LOOP },
        { id: 'e2', source: 'condition-1', target: 'loop-1', targetHandle: EdgeHandleEnum.END },
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['items'])] }

      expect(validateVariableReferences(activities, edges, context)).toEqual([])
    })

    it('rejects loop.item outside a loop body', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${loop.item}' } }),
      ]

      const errors = validateVariableReferences(activities, [])

      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('only available inside a loop body')
    })
  })

  describe('trigger references', () => {
    it('accepts valid trigger field', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${trigger.userId}' } }),
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['userId'])] }
      expect(validateVariableReferences(activities, [], context)).toEqual([])
    })

    it('errors on invalid trigger field', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${trigger.missing}' } }),
      ]
      const context: ValidationContext = { triggers: [makeTriggerWithInputs(['userId'])] }
      const errors = validateVariableReferences(activities, [], context)
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('missing')
      expect(errors[0].message).toContain('not a defined trigger field')
      expect(errors[0].suggestion).toContain('userId')
    })

    it('errors on trigger reference when no triggers provided', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { code: '${trigger.anything}' } }),
      ]
      const errors = validateVariableReferences(activities, [])
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('anything')
      expect(errors[0].message).toContain('not a defined trigger field')
    })

    it('collects schema fields from multiple triggers', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: '${trigger.fromWebhook}' },
        }),
      ]
      const context: ValidationContext = {
        triggers: [makeTriggerWithInputs(['fromManual']), makeTriggerWithInputs(['fromWebhook'])],
      }

      expect(validateVariableReferences(activities, [], context)).toEqual([])
    })
  })

  describe('loop scope (parity with backend template_expressions validator)', () => {
    it('accepts ${loop.item.<field>} on a node inside the loop body', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'each_host', type: ActivityTypeEnum.LOOP, parameters: {} }),
        makeActivity({
          id: 'check_host',
          name: 'Check host',
          type: 'script',
          parameters: { code: 'echo ${loop.item.host}' },
        }),
      ]
      const edges: EdgeConnection[] = [
        { id: 'e1', source: 'each_host', target: 'check_host', sourceHandle: EdgeHandleEnum.LOOP },
      ]

      expect(validateVariableReferences(activities, edges)).toEqual([])
    })
  })

  describe('edge cases', () => {
    it('handles empty workflow', () => {
      const warnings = validateVariableReferences([], [])
      expect(warnings).toEqual([])
    })

    it('handles activities with no parameters', () => {
      const activities: Activity[] = [makeActivity({ id: 'task-1', type: 'converge' })]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toEqual([])
    })

    it('handles activities with non-string parameters', () => {
      const activities: Activity[] = [
        makeActivity({ id: 'task-1', type: 'script_python', parameters: { timeout: 30, retry: true } }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toEqual([])
    })

    it('extracts references from nested parameter objects', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'http_request',
          parameters: {
            url: 'https://example.com',
            headers: { Authorization: 'Bearer ${missing_node.token}' },
          },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toHaveLength(1)
      expect(warnings[0].message).toContain('missing_node')
    })

    it('extracts references from form step dynamic dropdown expressions', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'form_prompt_1',
          type: 'form_prompt',
          name: 'Deploy gate',
          parameters: {
            form_definition: {
              fields: [
                {
                  value_name: 'target_env',
                  type: 'dropdown',
                  label: 'Target environment',
                  required: true,
                  options: {
                    source: 'dynamic',
                    expression: '${nonexistent_upstream.output.items}',
                    label_key: 'name',
                    value_key: 'id',
                  },
                },
              ],
            },
          },
        }),
      ]

      const errors = validateVariableReferences(activities, [])
      expect(errors).toHaveLength(1)
      expect(errors[0].message).toContain('nonexistent_upstream')
      expect(errors[0].message).toContain('output.items')
      expect(errors[0].message).toContain('does not exist in this workflow')
    })

    it('extracts references from parameter arrays', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { args: ['${missing_a.out}', '${missing_b.out}'] },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toHaveLength(2)
    })

    it('handles multiple references in a single string', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: '${gather.host} on port ${gather.port}' },
        }),
        makeActivity({ id: 'gather', type: 'script_python', parameters: { code: 'echo hi' } }),
      ]
      const edges: EdgeConnection[] = [{ id: 'e1', source: 'gather', target: 'task-1' }]

      const warnings = validateVariableReferences(activities, edges)
      expect(warnings).toEqual([])
    })

    it('does not produce duplicate warnings for the same node reference', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: '${missing.a} and ${missing.b}' },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      const nodeRefWarnings = warnings.filter((w) => w.id.startsWith('var-ref-node-'))
      expect(nodeRefWarnings).toHaveLength(1)
    })

    it('does not warn for strings without variable references', () => {
      const activities: Activity[] = [
        makeActivity({
          id: 'task-1',
          type: 'script_python',
          parameters: { code: 'echo "hello world"' },
        }),
      ]

      const warnings = validateVariableReferences(activities, [])
      expect(warnings).toEqual([])
    })
  })
})
