import { ExecutorTypeEnum, type Activity, type TaskActivity } from '@syntara/contracts'

import { generateUUID } from '../../../utils/generateUUID'
import { parseHttpRequestBody, safeJSONReviver } from '../../../utils/jsonSafeParse'
import { parseJsonEnvironment } from '../../../utils/parseJsonEnvironment'
import type { ActionFormData as RegistryActionFormData } from '../stepFormTypes'
import { headersEntriesToRecord } from '../utils/httpRequestForm'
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
function formatHttpBody(body: unknown): string | undefined {
  return typeof body === 'string' ? body : JSON.stringify(body, null, 2)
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
    body: executor === ExecutorTypeEnum.HTTP_REQUEST ? formatHttpBody(parameters.body) : undefined,
    credential_id: credentialId,
    parameters: isScript && parameters.environment ? JSON.stringify(parameters.environment, null, 2) : undefined,
    ...executionFields,
    settings: taskData.settings,
  }
}

function updatedHttpBody(saved: unknown, text: string | undefined): unknown {
  if ((text ?? '') === (formatHttpBody(saved) ?? '')) return saved
  return text ? parseHttpRequestBody(text) : undefined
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

  const body = updatedHttpBody(existingParameters?.body, data.body)
  if (body === undefined) delete parameters.body
  else parameters.body = body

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
  let parameters: Record<string, unknown>
  if (data.executor === ExecutorTypeEnum.HTTP_REQUEST) {
    const existing = taskData.type === ExecutorTypeEnum.HTTP_REQUEST ? taskData.parameters : undefined
    parameters = buildHttpRequestParameters(existing, data)
  } else {
    const existing =
      taskData.type === ExecutorTypeEnum.SCRIPT_PYTHON || taskData.type === ExecutorTypeEnum.SCRIPT_BASH
        ? taskData.parameters
        : undefined
    parameters = { ...existing, code: data.code ?? '' }
    const environment = parseJsonEnvironment(data.parameters)
    if (environment) parameters.environment = environment
    else delete parameters.environment
  }

  const executionProfile = buildScriptExecutionProfile(data.affinity, data.execution_target_id)
  if (executionProfile) parameters.execution_profile = executionProfile
  else delete parameters.execution_profile

  return { ...taskData, name: data.name, type: data.executor, settings: data.settings, parameters }
}
