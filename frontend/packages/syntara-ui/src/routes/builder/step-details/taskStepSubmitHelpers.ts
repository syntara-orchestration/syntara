import { ExecutorTypeEnum, type Activity, type TaskActivity } from '@syntara/contracts'

import { generateUUID } from '../../../utils/generateUUID'
import { PROTOTYPE_POLLUTION_KEYS, safeJSONReviver } from '../../../utils/jsonSafeParse'
import { parseJsonEnvironment } from '../../../utils/parseJsonEnvironment'
import type { ActionFormData as RegistryActionFormData } from '../stepFormTypes'
import { buildScriptExecutionProfile, parseScriptExecutionFormFields } from '../utils/scriptExecutionProfile'

export { safeJSONReviver }

function genericHttpCredentialId(bindings: unknown): string | undefined {
  if (!Array.isArray(bindings) || bindings.length !== 1) return undefined
  const binding: unknown = bindings[0]
  if (
    typeof binding === 'object' &&
    binding !== null &&
    'credential_recipe_id' in binding &&
    binding.credential_recipe_id === 'syntara.http.credential' &&
    'credential_ref' in binding &&
    typeof binding.credential_ref === 'string'
  )
    return binding.credential_ref
  return undefined
}

/**
 * Convert key-value entries from the form into a flat headers object.
 * Skips entries with empty keys and prototype pollution keys.
 */
function headersEntriesToRecord(
  entries: Array<{ key: string; value: string }> | undefined
): Record<string, string> | undefined {
  if (!entries?.length) return undefined

  const result: Record<string, string> = {}
  for (const { key, value } of entries) {
    const trimmedKey = key.trim()
    if (trimmedKey && !PROTOTYPE_POLLUTION_KEYS.has(trimmedKey)) result[trimmedKey] = value
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export function buildRegistryActionInitialData(
  executor: string,
  parameters: Record<string, unknown>,
  taskData: TaskActivity
): Partial<RegistryActionFormData> {
  let formExecutor: RegistryActionFormData['executor'] = ExecutorTypeEnum.HTTP_REQUEST
  if (executor === ExecutorTypeEnum.SCRIPT_PYTHON) {
    formExecutor = ExecutorTypeEnum.SCRIPT_PYTHON
  } else if (executor === ExecutorTypeEnum.SCRIPT_BASH) {
    formExecutor = ExecutorTypeEnum.SCRIPT_BASH
  }
  const isScript = executor === ExecutorTypeEnum.SCRIPT_PYTHON || executor === ExecutorTypeEnum.SCRIPT_BASH
  const executionFields = parseScriptExecutionFormFields(parameters)
  const credFields = parameters as { credentialId?: string; credential_id?: string }

  const savedCredentialId = credFields.credentialId ?? credFields.credential_id
  const hasBindings = Array.isArray(parameters.credential_bindings) && parameters.credential_bindings.length > 0
  // A mixed node needs an explicit new selection before the builder can replace its binding.
  let credentialId = savedCredentialId
  if (hasBindings)
    credentialId = savedCredentialId ? undefined : genericHttpCredentialId(parameters.credential_bindings)

  return {
    name: taskData.name,
    executor: formExecutor,
    code:
      executor === ExecutorTypeEnum.SCRIPT_PYTHON || executor === ExecutorTypeEnum.SCRIPT_BASH
        ? (parameters.code as string | undefined)
        : undefined,
    method:
      executor === ExecutorTypeEnum.HTTP_REQUEST
        ? (parameters.method as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | undefined)
        : undefined,
    url: executor === ExecutorTypeEnum.HTTP_REQUEST ? (parameters.url as string | undefined) : undefined,
    headers:
      executor === ExecutorTypeEnum.HTTP_REQUEST && parameters.headers
        ? Object.entries(parameters.headers as Record<string, string>).map(([key, value]) => ({
            id: generateUUID(),
            key,
            value: String(value),
          }))
        : undefined,
    body: (() => {
      if (executor !== ExecutorTypeEnum.HTTP_REQUEST || !parameters.body) {
        return undefined
      }
      return typeof parameters.body === 'string' ? parameters.body : JSON.stringify(parameters.body, null, 2)
    })(),
    credential_id: credentialId,
    parameters: isScript && parameters.environment ? JSON.stringify(parameters.environment, null, 2) : undefined,
    ...executionFields,
    settings: taskData.settings,
  }
}

function buildHttpRequestParameters(
  existingParameters: Record<string, unknown> | undefined,
  data: RegistryActionFormData
): Record<string, unknown> {
  const parameters: Record<string, unknown> = existingParameters ? { ...existingParameters } : {}

  parameters.method = data.method
  if (data.url || !data.credential_id) parameters.url = data.url ?? ''
  else delete parameters.url

  const apiHeaders = headersEntriesToRecord(data.headers)
  if (apiHeaders) {
    parameters.headers = apiHeaders
  } else {
    delete parameters.headers
  }

  if (data.body) {
    parameters.body = parseHttpBodyField(data.body)
  } else {
    delete parameters.body
  }

  if (data.credential_id) {
    delete parameters.credential_bindings
    parameters.credential_id = data.credential_id
    delete parameters.credentialId
  } else {
    const genericBinding = genericHttpCredentialId(parameters.credential_bindings)
    // A mixed generic binding must stay invalid until the user explicitly selects a credential.
    if (genericBinding && (parameters.credential_id || parameters.credentialId)) return parameters
    if (genericBinding) delete parameters.credential_bindings
    delete parameters.credential_id
    delete parameters.credentialId
  }

  return parameters
}

export function buildRegistryActivityUpdate(taskData: TaskActivity, data: RegistryActionFormData): Activity {
  const existingHttpConfig = taskData.type === ExecutorTypeEnum.HTTP_REQUEST ? taskData.parameters : undefined

  const isPythonScript = data.executor === ExecutorTypeEnum.SCRIPT_PYTHON
  const isBashScript = data.executor === ExecutorTypeEnum.SCRIPT_BASH
  const isScript = isPythonScript || isBashScript
  const scriptEnv = isScript ? parseJsonEnvironment(data.parameters) : undefined
  const existingScriptConfig =
    taskData.type === ExecutorTypeEnum.SCRIPT_PYTHON || taskData.type === ExecutorTypeEnum.SCRIPT_BASH
      ? taskData.parameters
      : undefined
  const scriptParameters = { ...existingScriptConfig, code: data.code ?? '' }
  const executionProfile = buildScriptExecutionProfile(data.affinity, data.execution_target_id)
  if (scriptEnv) {
    scriptParameters.environment = scriptEnv
  } else {
    delete scriptParameters.environment
  }
  if (executionProfile) {
    scriptParameters.execution_profile = executionProfile
  } else {
    delete scriptParameters.execution_profile
  }

  const httpParameters = buildHttpRequestParameters(existingHttpConfig, data)
  if (executionProfile) httpParameters.execution_profile = executionProfile
  else delete httpParameters.execution_profile

  return {
    ...taskData,
    name: data.name,
    type: data.executor,
    settings: data.settings,
    parameters: isScript ? scriptParameters : httpParameters,
  }
}

function parseHttpBodyField(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body, safeJSONReviver)
    // The HTTP Action accepts JSON objects or raw request text.
    if (parsed === null || typeof parsed === 'string' || (typeof parsed === 'object' && !Array.isArray(parsed))) {
      return parsed
    }
    return body
  } catch {
    return body
  }
}
