import { ExecutorTypeEnum, type TaskActivity } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import type { ActionFormData } from '../stepFormTypes'
import { ScriptAffinityEnum } from '../utils/scriptExecutionProfile'

import { buildRegistryActionInitialData, buildRegistryActivityUpdate, safeJSONReviver } from './taskStepSubmitHelpers'

const baseTask: TaskActivity = {
  id: 'task-1',
  name: 'Task',
  type: ExecutorTypeEnum.SCRIPT_PYTHON,
  parameters: { code: 'print(1)' },
}

describe('taskStepSubmitHelpers', () => {
  describe('safeJSONReviver', () => {
    it('strips prototype pollution keys', () => {
      const raw = '{"__proto__": {"x": 1}, "ok": true}'
      const parsed = JSON.parse(raw, safeJSONReviver) as Record<string, unknown>
      expect(parsed.ok).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(false)
    })

    it('returns other keys unchanged', () => {
      expect(JSON.parse('{"a":1}', safeJSONReviver)).toEqual({ a: 1 })
    })

    it('strips constructor and prototype keys', () => {
      expect(JSON.parse('{"constructor":1,"prototype":2,"ok":true}', safeJSONReviver)).toEqual({ ok: true })
    })
  })

  describe('buildRegistryActionInitialData', () => {
    it('maps script executor fields', () => {
      const data = buildRegistryActionInitialData(ExecutorTypeEnum.SCRIPT_PYTHON, { code: '1' }, baseTask)
      expect(data).toMatchObject({
        name: 'Task',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: '1',
      })
      expect(data).not.toHaveProperty('language')
    })

    it('maps http_request executor with object headers and object body', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.HTTP_REQUEST,
        {
          method: 'GET',
          url: 'https://example.com',
          headers: { 'X-Test': '1' },
          body: { foo: 'bar' },
        },
        baseTask
      )
      expect(data.executor).toBe(ExecutorTypeEnum.HTTP_REQUEST)
      expect(data.method).toBe('GET')
      expect(data.url).toBe('https://example.com')
      expect(data.headers).toEqual([expect.objectContaining({ key: 'X-Test', value: '1' })])
      expect(data.body).toContain('foo')
    })

    it('uses string body as-is for http_request', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.HTTP_REQUEST,
        { method: 'POST', url: 'https://x', body: 'plain' },
        baseTask
      )
      expect(data.body).toBe('plain')
    })

    it('includes credentialId when present on config', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.HTTP_REQUEST,
        { method: 'GET', url: 'https://x', credential_id: 'cred-1' },
        baseTask
      )
      expect(data.credential_id).toBe('cred-1')
    })

    it('maps legacy camelCase credentialId on http_request config', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.HTTP_REQUEST,
        { method: 'GET', url: 'https://x', credentialId: 'cred-legacy' },
        baseTask
      )
      expect(data.credential_id).toBe('cred-legacy')
    })

    it('populates parameters from environment for script executor', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.SCRIPT_PYTHON,
        { code: 'pass', environment: { MY_VAR: 'hello' } },
        baseTask
      )
      expect(data.parameters).toContain('MY_VAR')
      expect(data.parameters).toContain('hello')
    })

    it('omits parameters when no environment for script executor', () => {
      const data = buildRegistryActionInitialData(ExecutorTypeEnum.SCRIPT_PYTHON, { code: 'pass' }, baseTask)
      expect(data.parameters).toBeUndefined()
    })

    it('hydrates affinity and settings from execution_profile', () => {
      const taskWithSettings: TaskActivity = {
        ...baseTask,
        settings: { timeout: 120 },
      }
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.SCRIPT_PYTHON,
        {
          code: 'pass',
          execution_profile: { type: 'execution_target', execution_target_id: 'target-1' },
        },
        taskWithSettings
      )
      expect(data.affinity).toBe(ScriptAffinityEnum.REQUIRED_TARGET)
      expect(data.execution_target_id).toBe('target-1')
      expect(data.settings).toEqual({ timeout: 120 })
    })

    it('hydrates Bash execution profile fields', () => {
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.SCRIPT_BASH,
        { code: 'echo hello', execution_profile: { type: 'execution_target', execution_target_id: 'target-2' } },
        { ...baseTask, type: ExecutorTypeEnum.SCRIPT_BASH }
      )

      expect(data.executor).toBe(ExecutorTypeEnum.SCRIPT_BASH)
      expect(data.affinity).toBe(ScriptAffinityEnum.REQUIRED_TARGET)
      expect(data.execution_target_id).toBe('target-2')
    })

    it('includes task settings in initial form data', () => {
      const task: TaskActivity = {
        ...baseTask,
        settings: { timeout: 45 },
      }
      const data = buildRegistryActionInitialData(
        ExecutorTypeEnum.HTTP_REQUEST,
        { method: 'GET', url: 'https://example.com' },
        task
      )
      expect(data.settings).toEqual({ timeout: 45 })
    })
  })

  describe('buildRegistryActivityUpdate', () => {
    it('builds script activity config', () => {
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect(activity.type).toBe(ExecutorTypeEnum.SCRIPT_PYTHON)
      expect(activity.name).toBe('S')
      expect((activity.parameters as { code: string }).code).toBe('pass')
      expect(activity.parameters).not.toHaveProperty('language')
    })

    it('builds Bash nodes with the Bash type and preserves backend configuration', () => {
      const bashTask: TaskActivity = {
        id: 'bash-task',
        name: 'Bash Task',
        type: ExecutorTypeEnum.SCRIPT_BASH,
        parameters: {
          code: 'echo before',
          execution_profile: { type: 'execution_target', execution_target_id: 'target-1' },
          credential_bindings: [{ credential_recipe_id: 'registry/pull', credential_ref: 'credential-1' }],
        },
      }
      const data: ActionFormData = {
        name: 'Updated Bash',
        executor: ExecutorTypeEnum.SCRIPT_BASH,
        code: 'echo after',
        affinity: ScriptAffinityEnum.REQUIRED_TARGET,
        execution_target_id: 'target-1',
      }

      const activity = buildRegistryActivityUpdate(bashTask, data)

      expect(activity.type).toBe(ExecutorTypeEnum.SCRIPT_BASH)
      expect(activity.parameters).toEqual({
        code: 'echo after',
        execution_profile: { type: 'execution_target', execution_target_id: 'target-1' },
        credential_bindings: [{ credential_recipe_id: 'registry/pull', credential_ref: 'credential-1' }],
      })
      expect(activity.parameters).not.toHaveProperty('language')
    })

    it('persists execution_profile and settings for required_target affinity', () => {
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
        affinity: ScriptAffinityEnum.REQUIRED_TARGET,
        execution_target_id: 'target-1',
        settings: { timeout: 90 },
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect(activity.parameters).toMatchObject({
        execution_profile: { type: 'execution_target', execution_target_id: 'target-1' },
      })
      expect(activity.settings).toEqual({ timeout: 90 })
    })

    it('clears execution_profile when affinity is none', () => {
      const taskWithProfile: TaskActivity = {
        ...baseTask,
        parameters: {
          code: 'pass',
          execution_profile: { type: 'execution_target', execution_target_id: 'target-1' },
        },
      }
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
        affinity: ScriptAffinityEnum.NONE,
      }
      const activity = buildRegistryActivityUpdate(taskWithProfile, data)
      expect(activity.parameters).not.toHaveProperty('execution_profile')
    })

    it('converts header entries for http_request', () => {
      const data: ActionFormData = {
        name: 'H',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'POST',
        url: 'https://api',
        headers: [{ id: 'h1', key: 'X-A', value: '1' }],
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      const config = activity.parameters as { headers: Record<string, string> }
      expect(config.headers).toEqual({ 'X-A': '1' })
    })

    it('skips entries with empty keys', () => {
      const data: ActionFormData = {
        name: 'H',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api',
        headers: [
          { id: 'h1', key: '', value: 'ignored' },
          { id: 'h2', key: 'Accept', value: 'application/json' },
        ],
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { headers: Record<string, string> }).headers).toEqual({
        Accept: 'application/json',
      })
    })

    it('returns undefined headers when all entries have empty keys', () => {
      const data: ActionFormData = {
        name: 'H',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api',
        headers: [
          { id: 'h1', key: '', value: 'ignored' },
          { id: 'h2', key: '  ', value: 'also ignored' },
        ],
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { headers?: unknown }).headers).toBeUndefined()
    })

    it('parses JSON body and falls back to raw string when invalid', () => {
      const data: ActionFormData = {
        name: 'H',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api',
        body: '{"a":1}',
      }
      const withJson = buildRegistryActivityUpdate(baseTask, data)
      expect((withJson.parameters as { body: unknown }).body).toEqual({ a: 1 })

      const dataRaw: ActionFormData = { ...data, body: 'not-json' }
      const withRaw = buildRegistryActivityUpdate(baseTask, dataRaw)
      expect((withRaw.parameters as { body: string }).body).toBe('not-json')
    })

    it('omits headers when http_request has no headers', () => {
      const data: ActionFormData = {
        name: 'H',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api',
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { headers?: unknown }).headers).toBeUndefined()
    })

    it('preserves unedited http fields and clears omitted form fields', () => {
      const httpTask: TaskActivity = {
        id: 'http-1',
        name: 'API',
        type: ExecutorTypeEnum.HTTP_REQUEST,
        parameters: {
          method: 'GET',
          url: 'https://api.example.com',
          query_params: { page: '1', limit: '10' },
          credential_bindings: [{ credential_recipe_id: 'registry/pull', credential_ref: 'credential-1' }],
          headers: { Accept: 'application/json' },
          body: { stale: true },
          credential_id: 'cred-old',
        },
      }
      const data: ActionFormData = {
        name: 'Updated API',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api.example.com/v2',
      }

      const activity = buildRegistryActivityUpdate(httpTask, data)

      expect(activity.parameters).toEqual({
        method: 'GET',
        url: 'https://api.example.com/v2',
        query_params: { page: '1', limit: '10' },
        credential_bindings: [{ credential_recipe_id: 'registry/pull', credential_ref: 'credential-1' }],
      })
      expect(activity.parameters).not.toHaveProperty('headers')
      expect(activity.parameters).not.toHaveProperty('body')
      expect(activity.parameters).not.toHaveProperty('credential_id')
    })

    it('clears existing credential bindings when the selection is explicitly cleared', () => {
      const httpTask: TaskActivity = {
        id: 'http-1',
        name: 'API',
        type: ExecutorTypeEnum.HTTP_REQUEST,
        parameters: {
          method: 'GET',
          url: 'https://api.example.com',
          credential_bindings: [{ credential_recipe_id: 'syntara.http.credential', credential_ref: 'credential-1' }],
        },
      }
      const data: ActionFormData = {
        name: 'Updated API',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api.example.com',
        credential_bindings: [],
      }

      const activity = buildRegistryActivityUpdate(httpTask, data)

      expect(activity.parameters).not.toHaveProperty('credential_bindings')
    })

    it('clears legacy credentialId when no credential is selected', () => {
      const httpTask: TaskActivity = {
        id: 'http-1',
        name: 'API',
        type: ExecutorTypeEnum.HTTP_REQUEST,
        parameters: {
          method: 'GET',
          url: 'https://api.example.com',
          credentialId: 'cred-legacy',
        },
      }
      const data: ActionFormData = {
        name: 'Updated API',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api.example.com',
      }

      const activity = buildRegistryActivityUpdate(httpTask, data)

      expect(activity.parameters).not.toHaveProperty('credential_id')
      expect(activity.parameters).not.toHaveProperty('credentialId')
    })

    it('migrates legacy credentialId to a credential binding when a credential is selected', () => {
      const httpTask: TaskActivity = {
        id: 'http-1',
        name: 'API',
        type: ExecutorTypeEnum.HTTP_REQUEST,
        parameters: { method: 'GET', url: 'https://api.example.com', credentialId: 'cred-legacy' },
      }
      const data: ActionFormData = {
        name: 'Updated API',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api.example.com',
        credential_id: 'cred-new',
      }
      const activity = buildRegistryActivityUpdate(httpTask, data)
      expect(activity.parameters).toMatchObject({
        credential_bindings: [{ credential_recipe_id: 'syntara.http.credential', credential_ref: 'cred-new' }],
      })
      expect(activity.parameters).not.toHaveProperty('credential_id')
      expect(activity.parameters).not.toHaveProperty('credentialId')
    })

    it('passes settings from form data onto updated activity', () => {
      const httpTask: TaskActivity = {
        id: 'http-1',
        name: 'API',
        type: ExecutorTypeEnum.HTTP_REQUEST,
        parameters: { method: 'GET', url: 'https://api.example.com' },
        settings: { timeout: 30 },
      }
      const data: ActionFormData = {
        name: 'Updated API',
        executor: ExecutorTypeEnum.HTTP_REQUEST,
        method: 'GET',
        url: 'https://api.example.com',
        settings: { timeout: 120 },
      }

      const activity = buildRegistryActivityUpdate(httpTask, data)

      expect(activity.settings).toEqual({ timeout: 120 })
    })

    it('includes environment when script has valid parameters JSON', () => {
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
        parameters: '{"MY_VAR": "value"}',
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { environment: Record<string, string> }).environment).toEqual({
        MY_VAR: 'value',
      })
    })

    it('omits environment when script has no parameters', () => {
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { environment?: unknown }).environment).toBeUndefined()
    })

    it('omits environment when script parameters is invalid JSON', () => {
      const data: ActionFormData = {
        name: 'S',
        executor: ExecutorTypeEnum.SCRIPT_PYTHON,
        code: 'pass',
        parameters: 'not json',
      }
      const activity = buildRegistryActivityUpdate(baseTask, data)
      expect((activity.parameters as { environment?: unknown }).environment).toBeUndefined()
    })
  })
})

it('preserves EP HTTP configuration and unedited query parameters through save and reopen', () => {
  const parameters = {
    method: 'GET' as const,
    url: 'https://api.example.com/status',
    execution_profile: {
      type: 'execution_target' as const,
      execution_target_id: '550e8400-e29b-41d4-a716-446655440000',
    },
    credential_bindings: [
      { credential_recipe_id: 'syntara.http.bearer', credential_ref: '550e8400-e29b-41d4-a716-446655440002' },
    ],
    query_params: { page: '1' },
    headers: { 'X-Old': 'remove' },
    body: 'remove',
  }
  const task: TaskActivity = { id: 'http', name: 'HTTP', type: ExecutorTypeEnum.HTTP_REQUEST, parameters }
  const initial = buildRegistryActionInitialData(ExecutorTypeEnum.HTTP_REQUEST, parameters, task)
  const updated = buildRegistryActivityUpdate(task, {
    ...initial,
    name: 'Renamed HTTP',
    executor: ExecutorTypeEnum.HTTP_REQUEST,
    headers: [],
    body: '',
  })
  expect(updated.parameters).toMatchObject({
    execution_profile: {
      type: 'execution_target' as const,
      execution_target_id: '550e8400-e29b-41d4-a716-446655440000',
    },
    credential_bindings: [
      { credential_recipe_id: 'syntara.http.bearer', credential_ref: '550e8400-e29b-41d4-a716-446655440002' },
    ],
    query_params: { page: '1' },
  })
  expect(updated.parameters).not.toHaveProperty('headers')
  expect(updated.parameters).not.toHaveProperty('body')
  const reopened = buildRegistryActionInitialData(ExecutorTypeEnum.HTTP_REQUEST, updated.parameters, task)
  expect(reopened.execution_target_id).toBe('550e8400-e29b-41d4-a716-446655440000')
  expect(reopened.credential_bindings).toEqual(parameters.credential_bindings)
})
