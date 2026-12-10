import { ExecutorTypeEnum, type Activity, type TaskActivity } from '@syntara/contracts'

import { generateUUID } from '../../../utils/generateUUID'
import { PROTOTYPE_POLLUTION_KEYS, safeJSONReviver } from '../../../utils/jsonSafeParse'
import { parseJsonEnvironment } from '../../../utils/parseJsonEnvironment'
import type { ActionFormData as RegistryActionFormData } from '../stepFormTypes'
import { buildScriptExecutionProfile, parseScriptExecutionFormFields } from '../utils/scriptExecutionProfile'

export { safeJSONReviver }

type CredentialBinding = NonNullable<RegistryActionFormData['credential_bindings']>[number]

function isCredentialBinding(value: unknown): value is CredentialBinding {
  return (
    typeof value === 'object' &&
    value !== null &&
    'credential_recipe_id' in value &&
    typeof value.credential_recipe_id === 'string' &&
    'credential_ref' in value &&
    typeof value.credential_ref === 'string'
  )
}

function getHttpCredentialBindings(
  data: RegistryActionFormData,
  existingHttpConfig: Record<string, unknown> | undefined
): CredentialBinding[] | undefined {
  if (data.credential_bindings) return data.credential_bindings
  if (data.credential_id) {
    return [{ credential_recipe_id: 'syntara.http.credential', credential_ref: data.credential_id }]
  }
  if (Array.isArray(existingHttpConfig?.credential_bindings)) {
    return existingHttpConfig.credential_bindings.filter(isCredentialBinding)
  }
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
  const existingCredentialBindings = Array.isArray(parameters.credential_bindings)
    ? parameters.credential_bindings
    : undefined
  const legacyCredentialId = (parameters as { credential_id?: string }).credential_id
  const credFields = parameters as { credentialId?: string; credential_id?: string }
  const credentialBindings =
    existingCredentialBindings ??
    (legacyCredentialId
      ? [{ credential_recipe_id: 'syntara.http.credential', credential_ref: legacyCredentialId }]
      : undefined)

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
    credential_id: credFields.credentialId ?? credFields.credential_id ?? undefined,
    credential_bindings: credentialBindings,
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
  parameters.url = data.url ?? ''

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
    parameters.credential_id = data.credential_id
    delete parameters.credentialId
  } else {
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
  const credentialBindings = getHttpCredentialBindings(data, existingHttpConfig)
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
  delete httpParameters.credential_id
  delete httpParameters.credentialId
  if (executionProfile) {
    httpParameters.execution_profile = executionProfile
  } else {
    delete httpParameters.execution_profile
  }
  if (credentialBindings?.length) {
    httpParameters.credential_bindings = credentialBindings
  } else {
    delete httpParameters.credential_bindings
  }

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
    return JSON.parse(body, safeJSONReviver) as unknown
  } catch {
    return body
  }
}
