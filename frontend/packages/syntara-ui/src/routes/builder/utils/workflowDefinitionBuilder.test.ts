import { ActivityTypeEnum, TriggerTypeEnum, type Activity } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import type { EdgeConnection } from '../types/edge'

import {
  buildWorkflowDefinition,
  transformApprovalApprovers,
  transformStepParameters,
} from './workflowDefinitionBuilder'

/** Helper to create a minimal activity with a given ID for edge validation tests */
function activity(id: string): Activity {
  return { id, type: 'script_python', parameters: {} }
}

describe('buildWorkflowDefinition', () => {
  it('builds basic workflow definition with minimal data', () => {
    const result = buildWorkflowDefinition({
      workflowName: 'Test Workflow',
      workflowDescription: '',
      activities: [],
      triggers: [],
      edges: [],
    })

    expect(result).toEqual({
      schema_version: '2.1.0',
      name: 'Test Workflow',
      description: undefined,
      triggers: [],
      nodes: [],
      edges: [],
    })
  })

  it('includes description when provided', () => {
    const result = buildWorkflowDefinition({
      workflowName: 'Test Workflow',
      workflowDescription: 'Test Description',
      activities: [],
      triggers: [],
      edges: [],
    })

    expect(result.description).toBe('Test Description')
  })

  it('omits description when empty string', () => {
    const result = buildWorkflowDefinition({
      workflowName: 'Test Workflow',
      workflowDescription: '',
      activities: [],
      triggers: [],
      edges: [],
    })

    expect(result.description).toBeUndefined()
  })

  it('serializes form nodes without server-generated response schemas', () => {
    const formDefinition = {
      fields: [
        {
          type: 'text',
          value_name: 'notes',
          label: 'Notes',
          required: false,
        },
      ],
    }
    const responseSchema = { type: 'object', properties: { notes: { type: 'string' } } }
    const activities: Activity[] = [
      {
        id: 'form-prompt',
        name: 'Collect details',
        type: ActivityTypeEnum.FORM_PROMPT,
        parameters: {
          form_definition: formDefinition,
          response_schema: responseSchema,
        },
      },
      activity('finish'),
    ]
    const triggers: Activity[] = [
      {
        id: 'form-trigger',
        name: 'Start form',
        type: TriggerTypeEnum.FORM_TRIGGER,
        parameters: {
          form_definition: formDefinition,
          response_schema: responseSchema,
        },
      },
    ]

    const result = buildWorkflowDefinition({
      workflowName: 'Test',
      workflowDescription: '',
      activities,
      triggers,
      edges: [
        { id: 'e-start', source: 'trigger-0', target: 'form-prompt' },
        { id: 'e-submitted', source: 'form-prompt', target: 'finish', sourceHandle: 'submitted' },
      ],
    })

    expect(result.triggers[0].parameters).not.toHaveProperty('response_schema')
    expect(result.triggers[0].parameters).toMatchObject({ form_definition: formDefinition })
    expect(result.nodes[0].parameters).not.toHaveProperty('response_schema')
    expect(result.nodes[0].parameters).toMatchObject({ form_definition: formDefinition })
  })

  describe('Trigger mapping', () => {
    it('maps triggers with all properties', () => {
      const triggers: Activity[] = [
        {
          id: 'webhook_trigger_1',
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          name: 'My Webhook',
          parameters: { url: 'https://example.com' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [],
        triggers: triggers,
        edges: [],
      })

      expect(result.triggers).toEqual([
        {
          id: 'webhook_trigger_1',
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          name: 'My Webhook',
          parameters: { url: 'https://example.com' },
        },
      ])
    })

    it('omits trigger name when not provided', () => {
      const triggers: Activity[] = [
        {
          id: 'trigger-1',
          type: TriggerTypeEnum.MANUAL_TRIGGER,
          parameters: {},
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [],
        triggers: triggers,
        edges: [],
      })

      expect(result.triggers[0]).not.toHaveProperty('name')
    })

    it('persists form_trigger parameters in workflow definition', () => {
      const triggers: Activity[] = [
        {
          id: 'form',
          name: 'Start form',
          type: TriggerTypeEnum.FORM_TRIGGER,
          parameters: {
            form_definition: {
              fields: [
                {
                  type: 'text',
                  value_name: 'notes',
                  label: 'Notes',
                  required: false,
                },
              ],
            },
            message: 'Please fill out the form',
            submit_label: 'Submit',
            success_message: 'Thanks',
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [activity('task-1')],
        triggers,
        edges: [{ id: 'e1', source: 'trigger-0', target: 'task-1' }],
      })

      expect(result.triggers[0]).toMatchObject({
        id: 'form',
        name: 'Start form',
        type: TriggerTypeEnum.FORM_TRIGGER,
      })
      expect(result.triggers[0].parameters).toMatchObject({
        message: 'Please fill out the form',
        submit_label: 'Submit',
        success_message: 'Thanks',
        form_definition: {
          fields: [{ type: 'text', value_name: 'notes', label: 'Notes', required: false }],
        },
      })
    })

    it('uses empty config when config is undefined', () => {
      const triggers: Activity[] = [
        {
          id: 'trigger-1',
          type: TriggerTypeEnum.MANUAL_TRIGGER,
          parameters: undefined as unknown as Record<string, unknown>,
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [],
        triggers: triggers,
        edges: [],
      })

      expect(result.triggers[0].parameters).toEqual({})
    })
  })

  describe('Activity (node) mapping', () => {
    it('maps activities with all properties', () => {
      const activities: Activity[] = [
        {
          id: 'task-1',
          type: 'script_python',
          name: 'My Script',
          parameters: { code: 'print("hello")' },
          settings: { timeout: 300, retry_policy: { max_retries: 3 } },
          outputs: { result: '$.output' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).toMatchObject({
        id: 'task-1',
        type: 'script_python',
        name: 'My Script',
        parameters: { code: 'print("hello")' },
        settings: { timeout: 300, retry_policy: { max_retries: 3 } },
        outputs: { result: '$.output' },
      })
    })

    it('includes inputs when activity has inputs property', () => {
      const activities: Activity[] = [
        {
          id: 'task-1',
          type: 'script_python',
          parameters: {},
          inputs: { param1: 'value1', param2: 'value2' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).toHaveProperty('inputs')
      expect(result.nodes[0].inputs).toEqual({ param1: 'value1', param2: 'value2' })
    })

    it('omits inputs when activity does not have inputs property', () => {
      const activities: Activity[] = [
        {
          id: 'task-1',
          type: 'script_python',
          parameters: {},
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).not.toHaveProperty('inputs')
    })

    it('omits optional properties when not provided', () => {
      const activities: Activity[] = [
        {
          id: 'task-1',
          type: 'script_python',
          parameters: {},
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).not.toHaveProperty('name')
      expect(result.nodes[0]).not.toHaveProperty('settings')
      expect(result.nodes[0]).not.toHaveProperty('outputs')
    })

    it('includes settings when provided', () => {
      const activities: Activity[] = [
        {
          id: 'task-1',
          type: 'script_python',
          parameters: {},
          settings: { timeout: 300, continue_on_failure: true },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).toHaveProperty('settings', { timeout: 300, continue_on_failure: true })
    })

    it('omits fallback_behavior from saved definition (backend schema uses fallback_decision only)', () => {
      const activities: Activity[] = [
        {
          id: 'form-1',
          type: ActivityTypeEnum.FORM_PROMPT,
          parameters: { form_definition: { type: 'object' }, fallback_decision: 'fallback' },
          settings: { continue_on_failure: false },
        },
      ]
      const edges: EdgeConnection[] = [
        { id: 'e-fallback', source: 'form-1', target: 'next-1', sourceHandle: 'fallback' },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [...activities, activity('next-1')],
        triggers: [],
        edges,
      })

      expect(result.nodes[0]).toHaveProperty('settings', { continue_on_failure: false })
      expect(result.nodes[0].parameters).toMatchObject({
        fallback_decision: 'fallback',
      })
      expect(result.nodes[0].parameters).not.toHaveProperty('fallback_behavior')
    })

    it('persists form_prompt parameters and settings in workflow definition', () => {
      const activities: Activity[] = [
        {
          id: 'form-1',
          name: 'Collect details',
          type: ActivityTypeEnum.FORM_PROMPT,
          parameters: {
            form_definition: { type: 'object', properties: { notes: { type: 'string' } } },
            message: 'Please complete the form',
            responder_users: ['alice'],
            responder_groups: ['operators'],
            response_window: 7200,
            fallback_decision: 'submit',
            submit_label: 'Send',
            success_message: 'Done',
            timezone: 'UTC',
          },
          settings: { continue_on_failure: true, timeout: 600 },
        },
      ]
      const edges: EdgeConnection[] = [
        { id: 'e-submitted', source: 'form-1', target: 'next-1', sourceHandle: 'submitted' },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [...activities, activity('next-1')],
        triggers: [],
        edges,
      })

      expect(result.nodes[0]).toMatchObject({
        id: 'form-1',
        name: 'Collect details',
        type: ActivityTypeEnum.FORM_PROMPT,
        settings: { continue_on_failure: true, timeout: 600 },
      })
      expect(result.nodes[0].parameters).toMatchObject({
        message: 'Please complete the form',
        responder_users: ['alice'],
        responder_groups: ['operators'],
        response_window: 7200,
        fallback_decision: 'submit',
        submit_label: 'Send',
        success_message: 'Done',
      })
    })

    it('transforms approval node approver users from objects to string arrays', () => {
      const activities: Activity[] = [
        {
          id: 'approval-1',
          type: 'approval',
          parameters: {
            approver_users: [
              { id: 'user-1', username: 'alice' },
              { id: 'user-2', username: 'bob' },
            ],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        approver_users: ['alice', 'bob'],
      })
    })

    it('transforms approval node approver groups from objects to string arrays', () => {
      const activities: Activity[] = [
        {
          id: 'approval-1',
          type: 'approval',
          parameters: {
            approver_groups: [
              { id: 'group-1', name: 'admins' },
              { id: 'group-2', name: 'reviewers' },
            ],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        approver_groups: ['admins', 'reviewers'],
      })
    })

    it('transforms both approver users and groups in approval node', () => {
      const activities: Activity[] = [
        {
          id: 'approval-1',
          type: 'approval',
          parameters: {
            approver_users: [{ id: 'user-1', username: 'alice' }],
            approver_groups: [{ id: 'group-1', name: 'admins' }],
            other_field: 'unchanged',
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        approver_users: ['alice'],
        approver_groups: ['admins'],
        other_field: 'unchanged',
      })
    })

    it('handles approver arrays that are already strings', () => {
      const activities: Activity[] = [
        {
          id: 'approval-1',
          type: 'approval',
          parameters: {
            approver_users: ['alice', 'bob'],
            approver_groups: ['admins'],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        approver_users: ['alice', 'bob'],
        approver_groups: ['admins'],
      })
    })

    it('does not transform approvers for non-approval nodes', () => {
      const activities: Activity[] = [
        {
          id: 'script-1',
          type: 'script_python',
          parameters: {
            approver_users: [{ id: 'user-1', username: 'alice' }],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      // Should remain unchanged for non-approval nodes
      expect(result.nodes[0].parameters).toEqual({
        approver_users: [{ id: 'user-1', username: 'alice' }],
      })
    })

    it('canonicalizes agentic node with SELECTED strategy and missing tool selections to NONE', () => {
      const activities: Activity[] = [
        {
          id: 'agent-1',
          type: ActivityTypeEnum.AGENTIC,
          name: 'Task Agent',
          parameters: {
            prompt: 'Say hello',
            tool_selection_strategy: 'SELECTED',
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        prompt: 'Say hello',
        tool_selection_strategy: 'NONE',
      })
      expect(result.nodes[0].parameters).not.toHaveProperty('tool_selections')
    })

    it('canonicalizes agentic node with SELECTED strategy and empty tool selections to NONE', () => {
      const activities: Activity[] = [
        {
          id: 'agent-1',
          type: ActivityTypeEnum.AGENTIC,
          name: 'Task Agent',
          parameters: {
            tool_selection_strategy: 'SELECTED',
            tool_selections: [],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        tool_selection_strategy: 'NONE',
      })
      expect(result.nodes[0].parameters).not.toHaveProperty('tool_selections')
    })

    it('keeps agentic node with SELECTED strategy and non-empty tool selections unchanged', () => {
      const activities: Activity[] = [
        {
          id: 'agent-1',
          type: ActivityTypeEnum.AGENTIC,
          name: 'Task Agent',
          parameters: {
            tool_selection_strategy: 'SELECTED',
            tool_selections: ['tool-1', 'tool-2'],
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters).toEqual({
        tool_selection_strategy: 'SELECTED',
        tool_selections: ['tool-1', 'tool-2'],
      })
    })
  })

  describe('Edge mapping', () => {
    it('maps basic edge without handles', () => {
      const activities = [activity('task-1'), activity('task-2')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'task-2',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0]).toEqual({
        from: 'task-1',
        to: 'task-2',
      })
    })

    it('maps sourceHandle to from_port', () => {
      const activities = [activity('loop-1'), activity('task-1')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'loop-1',
          target: 'task-1',
          sourceHandle: 'loop',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0]).toEqual({
        from: 'loop-1',
        to: 'task-1',
        from_port: 'iterate', // loop → iterate
      })
    })

    it('maps targetHandle to to_port', () => {
      const activities = [activity('task-1'), activity('loop-1')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'loop-1',
          targetHandle: 'done',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0]).toEqual({
        from: 'task-1',
        to: 'loop-1',
        to_port: 'complete', // done → complete
      })
    })

    it('omits to_port when targetHandle is "target"', () => {
      const activities = [activity('task-1'), activity('task-2')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'task-2',
          targetHandle: 'target',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0]).toEqual({
        from: 'task-1',
        to: 'task-2',
      })
      expect(result.edges[0]).not.toHaveProperty('to_port')
    })

    it('omits to_port when targetHandle is undefined', () => {
      const activities = [activity('task-1'), activity('task-2')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'task-2',
          targetHandle: undefined,
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0]).not.toHaveProperty('to_port')
    })
  })

  describe('Trigger ID mapping in edges', () => {
    it('maps trigger display ID to definition ID in source', () => {
      const activities = [activity('task-1')]
      const triggers: Activity[] = [
        {
          id: 'webhook_trigger_1',
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          parameters: {},
        },
      ]

      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'trigger-0', // Display ID
          target: 'task-1',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: triggers,
        edges,
      })

      expect(result.edges[0].from).toBe('webhook_trigger_1') // Mapped to definition ID
    })

    it('maps trigger display ID to definition ID in target', () => {
      const activities = [activity('task-1')]
      const triggers: Activity[] = [
        {
          id: 'webhook_trigger_1',
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          parameters: {},
        },
      ]

      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'trigger-0', // Display ID
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: triggers,
        edges,
      })

      expect(result.edges[0].to).toBe('webhook_trigger_1') // Mapped to definition ID
    })

    it('SECURITY: throws error when trigger has no id property (prevents display ID leak)', () => {
      const triggers: Activity[] = [
        {
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          parameters: {},
        } as Activity, // No id property
      ]

      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'trigger-0',
          target: 'task-1',
        },
      ]

      // SECURITY: Must throw instead of falling back to display ID
      // Display IDs (trigger-0) are ephemeral UI constructs and must never
      // appear in persisted workflow definitions sent to backend API
      expect(() =>
        buildWorkflowDefinition({
          workflowName: 'Test',
          workflowDescription: '',
          activities: [],
          triggers: triggers,
          edges,
        })
      ).toThrow(/Trigger at index 0 is missing an ID.*Display IDs like "trigger-0" cannot be used/)
    })

    it('uses source ID as-is when not a trigger reference', () => {
      const activities = [activity('task-1'), activity('task-2')]
      const edges: EdgeConnection[] = [
        {
          id: 'e1',
          source: 'task-1',
          target: 'task-2',
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges,
      })

      expect(result.edges[0].from).toBe('task-1')
      expect(result.edges[0].to).toBe('task-2')
    })

    it('handles multiple triggers with correct index mapping', () => {
      const activities = [activity('task-1'), activity('task-2'), activity('task-3')]
      const triggers: Activity[] = [
        { id: 'trigger_a', type: TriggerTypeEnum.MANUAL_TRIGGER, parameters: {} },
        { id: 'trigger_b', type: TriggerTypeEnum.WEBHOOK_TRIGGER, parameters: {} },
        { id: 'trigger_c', type: TriggerTypeEnum.SCHEDULED, parameters: {} },
      ]

      const edges: EdgeConnection[] = [
        { id: 'e1', source: 'trigger-0', target: 'task-1' },
        { id: 'e2', source: 'trigger-1', target: 'task-2' },
        { id: 'e3', source: 'trigger-2', target: 'task-3' },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: triggers,
        edges,
      })

      expect(result.edges[0].from).toBe('trigger_a')
      expect(result.edges[1].from).toBe('trigger_b')
      expect(result.edges[2].from).toBe('trigger_c')
    })
  })

  describe('Complex workflow', () => {
    it('builds complete workflow with triggers, activities, and edges', () => {
      const triggers: Activity[] = [
        {
          id: 'webhook_trigger_1',
          type: TriggerTypeEnum.WEBHOOK_TRIGGER,
          name: 'My Webhook',
          parameters: { url: 'https://example.com' },
        },
      ]

      const activities: Activity[] = [
        {
          id: 'loop-1',
          type: 'loop',
          name: 'Process Items',
          parameters: { type: 'for_each', items: '$.items' },
        },
        {
          id: 'task-1',
          type: 'script_python',
          name: 'Process Item',
          parameters: { code: 'print(item)' },
          inputs: { item: '$.current_item' },
        },
      ]

      const edges: EdgeConnection[] = [
        { id: 'e1', source: 'trigger-0', target: 'loop-1' },
        { id: 'e2', source: 'loop-1', target: 'task-1', sourceHandle: 'loop' },
        { id: 'e3', source: 'task-1', target: 'loop-1', targetHandle: 'done' },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Complex Workflow',
        workflowDescription: 'A complex test workflow',
        activities: activities,
        triggers: triggers,
        edges,
      })

      expect(result).toMatchObject({
        schema_version: '2.1.0',
        name: 'Complex Workflow',
        description: 'A complex test workflow',
      })
      expect(result.triggers).toHaveLength(1)
      expect(result.nodes).toHaveLength(2)
      expect(result.edges).toHaveLength(3)

      // Verify trigger ID mapping
      expect(result.edges[0].from).toBe('webhook_trigger_1')
      // Verify port mapping
      expect(result.edges[1].from_port).toBe('iterate')
      expect(result.edges[2].to_port).toBe('complete')
    })
  })

  describe('Condition expression transformation', () => {
    it('transforms UI negation syntax (!) to backend syntax (not) for condition nodes', () => {
      const activities: Activity[] = [
        {
          id: 'cond-1',
          type: 'condition',
          name: 'Check Status',
          parameters: { condition: '!(${status} == "completed")' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters.condition).toBe('not (${status} == "completed")')
    })

    it('transforms UI negation syntax (!) to backend syntax (not) for loop nodes', () => {
      const activities: Activity[] = [
        {
          id: 'loop-1',
          type: 'loop',
          name: 'While Loop',
          parameters: { type: 'while', condition: '!(${done} == true)' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters.condition).toBe('not (${done} == true)')
    })

    it('preserves condition expressions without negation', () => {
      const activities: Activity[] = [
        {
          id: 'cond-1',
          type: 'condition',
          name: 'Check Value',
          parameters: { condition: '${value} > 10' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters.condition).toBe('${value} > 10')
    })

    it('handles complex nested expressions with negation', () => {
      const activities: Activity[] = [
        {
          id: 'cond-1',
          type: 'condition',
          name: 'Complex Check',
          parameters: { condition: '!((${a} > 5 && ${b} < 10))' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters.condition).toBe('not ((${a} > 5 and ${b} < 10))')
    })

    it('does not transform non-condition/loop node configs', () => {
      const activities: Activity[] = [
        {
          id: 'script-1',
          type: 'script_python',
          name: 'Script',
          parameters: { code: 'if !done: pass' }, // Python code with !, not a condition expression
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0].parameters.code).toBe('if !done: pass')
    })

    it('handles condition expressions that are already in backend format', () => {
      const activities: Activity[] = [
        {
          id: 'cond-1',
          type: 'condition',
          name: 'Check',
          parameters: { condition: 'not (${value} == "test")' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      // Should remain in backend format
      expect(result.nodes[0].parameters.condition).toBe('not (${value} == "test")')
    })

    it('transforms "contains" operator to Python "in" operator with reversed operands', () => {
      const activities: Activity[] = [
        {
          id: 'cond1',
          type: 'condition',
          name: 'Check Message',
          parameters: { condition: '${message.text} contains "Hello"' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      // UI: ${message.text} contains "Hello"
      // Backend: "Hello" in ${message.text}
      expect(result.nodes[0].parameters.condition).toBe('"Hello" in ${message.text}')
    })

    it('transforms negated "contains" to "not in" operator', () => {
      const activities: Activity[] = [
        {
          id: 'cond1',
          type: 'condition',
          name: 'Check No Spam',
          parameters: { condition: '!(${email.body} contains "spam")' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      // UI: !(${email.body} contains "spam")
      // Backend: "spam" not in ${email.body}
      expect(result.nodes[0].parameters.condition).toBe('"spam" not in ${email.body}')
    })

    it('transforms "contains" in complex expressions', () => {
      const activities: Activity[] = [
        {
          id: 'cond1',
          type: 'condition',
          name: 'Complex Check',
          parameters: { condition: '${age} >= 18 && ${name} contains "Smith"' },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      // Should transform both && to 'and' and 'contains' to 'in'
      expect(result.nodes[0].parameters.condition).toBe('(${age} >= 18 and "Smith" in ${name})')
    })

    it('transforms switch case conditions from UI to backend format', () => {
      const activities: Activity[] = [
        {
          id: 'switch-1',
          type: 'switch',
          name: 'Route',
          parameters: {
            cases: [
              { port: 'case_0', label: 'Path 1', condition: '!(${status} == "blocked")' },
              { port: 'case_1', label: 'Path 2', condition: '${priority} > 5' },
            ],
            default_port: 'default',
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      const cases = result.nodes[0].parameters.cases as Array<{ condition: string }>
      expect(cases[0].condition).toBe('not (${status} == "blocked")')
      expect(cases[1].condition).toBe('${priority} > 5')
    })

    it('transforms switch case conditions with contains operator', () => {
      const activities: Activity[] = [
        {
          id: 'switch-1',
          type: 'switch',
          name: 'Route',
          parameters: {
            cases: [{ port: 'case_0', label: 'Path 1', condition: '${name} contains "admin"' }],
            default_port: 'default',
          },
        },
      ]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      const cases = result.nodes[0].parameters.cases as Array<{ condition: string }>
      expect(cases[0].condition).toBe('"admin" in ${name}')
    })
  })

  describe('Node positions', () => {
    it('includes position on nodes when nodePositions is provided', () => {
      const activities: Activity[] = [activity('task-1'), activity('task-2')]
      const nodePositions = { 'task-1': { x: 100, y: 200 }, 'task-2': { x: 300, y: 400 } }

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
        nodePositions,
      })

      expect(result.nodes[0].position).toEqual({ x: 100, y: 200 })
      expect(result.nodes[1].position).toEqual({ x: 300, y: 400 })
    })

    it('includes position on triggers when nodePositions is provided', () => {
      const triggers: Activity[] = [{ id: 'trigger_1', type: TriggerTypeEnum.MANUAL_TRIGGER, parameters: {} }]
      const nodePositions = { trigger_1: { x: 50, y: 75 } }

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: [],
        triggers: triggers,
        edges: [],
        nodePositions,
      })

      expect(result.triggers[0].position).toEqual({ x: 50, y: 75 })
    })

    it('omits position when node has no stored position', () => {
      const activities: Activity[] = [activity('task-1')]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
        nodePositions: { 'other-node': { x: 10, y: 20 } },
      })

      expect(result.nodes[0]).not.toHaveProperty('position')
    })

    it('omits position when nodePositions is empty', () => {
      const activities: Activity[] = [activity('task-1')]

      const result = buildWorkflowDefinition({
        workflowName: 'Test',
        workflowDescription: '',
        activities: activities,
        triggers: [],
        edges: [],
      })

      expect(result.nodes[0]).not.toHaveProperty('position')
    })
  })
})

describe('transformApprovalApprovers', () => {
  it('transforms approver_users from objects to strings', () => {
    const input = {
      approver_users: [
        { id: 1, username: 'alice' },
        { id: 2, username: 'bob' },
      ],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice', 'bob'])
  })

  it('transforms approver_groups from objects to strings', () => {
    const input = {
      approver_groups: [
        { id: 1, name: 'admins' },
        { id: 2, name: 'developers' },
      ],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_groups).toEqual(['admins', 'developers'])
  })

  it('transforms both users and groups simultaneously', () => {
    const input = {
      approver_users: [{ id: 1, username: 'alice' }],
      approver_groups: [{ id: 1, name: 'admins' }],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice'])
    expect(result.approver_groups).toEqual(['admins'])
  })

  it('is idempotent - transforms strings to same strings', () => {
    const input = {
      approver_users: ['alice', 'bob'],
      approver_groups: ['admins', 'developers'],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice', 'bob'])
    expect(result.approver_groups).toEqual(['admins', 'developers'])
  })

  it('handles missing approver fields', () => {
    const input = { other_field: 'value' }

    const result = transformApprovalApprovers(input)

    expect(result).toEqual({ other_field: 'value' })
  })

  it('handles null values gracefully', () => {
    const input = {
      approver_users: null,
      approver_groups: null,
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toBeNull()
    expect(result.approver_groups).toBeNull()
  })

  it('handles undefined values gracefully', () => {
    const input = {
      approver_users: undefined,
      approver_groups: undefined,
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toBeUndefined()
    expect(result.approver_groups).toBeUndefined()
  })

  it('preserves other parameters unchanged', () => {
    const input = {
      approver_users: [{ id: 1, username: 'alice' }],
      timeout: 300,
      message: 'Please approve',
      continue_on_failure: true,
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice'])
    expect(result.timeout).toBe(300)
    expect(result.message).toBe('Please approve')
    expect(result.continue_on_failure).toBe(true)
  })

  it('handles mixed array types gracefully - objects and strings', () => {
    const input = {
      approver_users: [{ id: 1, username: 'alice' }, 'bob'],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice', 'bob'])
  })

  it('handles objects without username property', () => {
    const input = {
      approver_users: [
        { id: 1, invalid: 'value' },
        { id: 2, username: 'bob' },
      ],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['[object Object]', 'bob'])
  })

  it('handles objects without name property in groups', () => {
    const input = {
      approver_groups: [
        { id: 1, invalid: 'value' },
        { id: 2, name: 'admins' },
      ],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_groups).toEqual(['[object Object]', 'admins'])
  })

  it('handles null in array', () => {
    const input = {
      approver_users: [{ id: 1, username: 'alice' }, null, { id: 2, username: 'bob' }],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual(['alice', 'null', 'bob'])
  })

  it('handles empty arrays', () => {
    const input = {
      approver_users: [],
      approver_groups: [],
    }

    const result = transformApprovalApprovers(input)

    expect(result.approver_users).toEqual([])
    expect(result.approver_groups).toEqual([])
  })

  it('does not mutate the original object', () => {
    const input = {
      approver_users: [{ id: 1, username: 'alice' }],
    }

    const result = transformApprovalApprovers(input)

    expect(input.approver_users).toEqual([{ id: 1, username: 'alice' }])
    expect(result.approver_users).toEqual(['alice'])
    expect(result).not.toBe(input)
  })
})

describe('transformStepParameters', () => {
  describe('condition and loop', () => {
    it('transforms UI negation syntax to backend syntax for condition nodes', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONDITION, {
        condition: '!(${status} == "completed")',
      })

      expect(result.condition).toBe('not (${status} == "completed")')
    })

    it('transforms UI negation syntax to backend syntax for loop nodes', () => {
      const result = transformStepParameters(ActivityTypeEnum.LOOP, {
        type: 'while',
        condition: '!(${done} == true)',
      })

      expect(result.condition).toBe('not (${done} == true)')
    })

    it('transforms contains to Python in with reversed operands', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONDITION, {
        condition: '${message.text} contains "Hello"',
      })

      expect(result.condition).toBe('"Hello" in ${message.text}')
    })

    it('leaves already-backend condition expressions unchanged', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONDITION, {
        condition: 'not (${value} == "test")',
      })

      expect(result.condition).toBe('not (${value} == "test")')
    })

    it('leaves non-string condition values unchanged', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONDITION, { condition: 42 })

      expect(result.condition).toBe(42)
    })

    it('does not transform condition on unrelated node types', () => {
      const result = transformStepParameters(ActivityTypeEnum.SCRIPT_PYTHON, {
        condition: '!(${status} == "completed")',
      })

      expect(result.condition).toBe('!(${status} == "completed")')
    })
  })

  describe('switch', () => {
    it('transforms switch case conditions from UI to backend format', () => {
      const result = transformStepParameters(ActivityTypeEnum.SWITCH, {
        cases: [
          { port: 'case_0', label: 'Path 1', condition: '!(${status} == "blocked")' },
          { port: 'case_1', label: 'Path 2', condition: '${priority} > 5' },
        ],
        default_port: 'default',
        _uiOnly: true,
      })

      const cases = result.cases as Array<{ condition: string }>
      expect(cases[0].condition).toBe('not (${status} == "blocked")')
      expect(cases[1].condition).toBe('${priority} > 5')
      expect(result.default_port).toBe('default')
      expect(result).not.toHaveProperty('_uiOnly')
    })

    it('leaves cases unchanged when they are not a valid switch case array', () => {
      const cases = [{ port: 'case_0' }]
      const result = transformStepParameters(ActivityTypeEnum.SWITCH, { cases })

      expect(result.cases).toEqual(cases)
    })
  })

  describe('approval', () => {
    it('transforms approver objects to username and group name strings', () => {
      const result = transformStepParameters(ActivityTypeEnum.APPROVAL, {
        approver_users: [{ id: 'user-1', username: 'alice' }],
        approver_groups: [{ id: 'group-1', name: 'admins' }],
        timeout: 300,
      })

      expect(result).toEqual({
        approver_users: ['alice'],
        approver_groups: ['admins'],
        timeout: 300,
      })
    })

    it('does not transform approvers for non-approval nodes', () => {
      const result = transformStepParameters(ActivityTypeEnum.SCRIPT_PYTHON, {
        approver_users: [{ id: 'user-1', username: 'alice' }],
      })

      expect(result.approver_users).toEqual([{ id: 'user-1', username: 'alice' }])
    })
  })

  describe('converge', () => {
    it('strips branches and keeps other parameters', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONVERGE, {
        branches: ['a', 'b'],
        timeout: 30,
      })

      expect(result).toEqual({ timeout: 30 })
    })

    it('leaves parameters unchanged when branches is absent', () => {
      const result = transformStepParameters(ActivityTypeEnum.CONVERGE, { timeout: 30 })

      expect(result).toEqual({ timeout: 30 })
    })
  })

  describe('agentic', () => {
    it('rewrites SELECTED with missing tool_selections to NONE', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, {
        prompt: 'Say hello',
        tool_selection_strategy: 'SELECTED',
      })

      expect(result).toEqual({
        prompt: 'Say hello',
        tool_selection_strategy: 'NONE',
      })
      expect(result).not.toHaveProperty('tool_selections')
    })

    it('rewrites SELECTED with empty tool_selections to NONE and drops the key', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, {
        tool_selection_strategy: 'SELECTED',
        tool_selections: [],
      })

      expect(result.tool_selection_strategy).toBe('NONE')
      expect(result).not.toHaveProperty('tool_selections')
    })

    it('rewrites SELECTED with null tool_selections to NONE and drops the key', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, {
        tool_selection_strategy: 'SELECTED',
        tool_selections: null,
      })

      expect(result.tool_selection_strategy).toBe('NONE')
      expect(result).not.toHaveProperty('tool_selections')
    })

    it('keeps SELECTED with non-empty tool_selections unchanged', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, {
        tool_selection_strategy: 'SELECTED',
        tool_selections: ['tool-1', 'tool-2'],
      })

      expect(result).toEqual({
        tool_selection_strategy: 'SELECTED',
        tool_selections: ['tool-1', 'tool-2'],
      })
    })

    it('leaves ALL and NONE strategies unchanged', () => {
      expect(transformStepParameters(ActivityTypeEnum.AGENTIC, { tool_selection_strategy: 'ALL' })).toEqual({
        tool_selection_strategy: 'ALL',
      })
      expect(transformStepParameters(ActivityTypeEnum.AGENTIC, { tool_selection_strategy: 'NONE' })).toEqual({
        tool_selection_strategy: 'NONE',
      })
    })

    it('leaves a null strategy unchanged', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, {
        prompt: 'Say hello',
        tool_selection_strategy: null,
      })

      expect(result).toEqual({ prompt: 'Say hello', tool_selection_strategy: null })
    })

    it('leaves parameters without a strategy unchanged', () => {
      const result = transformStepParameters(ActivityTypeEnum.AGENTIC, { prompt: 'Say hello' })

      expect(result).toEqual({ prompt: 'Say hello' })
      expect(result).not.toHaveProperty('tool_selection_strategy')
    })

    it('does not rewrite strategy on non-agentic nodes', () => {
      const result = transformStepParameters(ActivityTypeEnum.SCRIPT_PYTHON, {
        tool_selection_strategy: 'SELECTED',
      })

      expect(result.tool_selection_strategy).toBe('SELECTED')
    })
  })
})
