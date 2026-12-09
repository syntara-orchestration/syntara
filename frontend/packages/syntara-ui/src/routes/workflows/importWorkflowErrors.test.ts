import { describe, expect, it } from 'vitest'

import {
  IMPORT_DEFAULT_ERROR_MESSAGE,
  IMPORT_INVALID_FORMAT_MESSAGE,
  IMPORT_NAME_CONFLICT_MESSAGE,
  getImportWorkflowApiErrorAlert,
  getImportWorkflowFileErrorMessage,
} from './importWorkflowErrors'

describe('getImportWorkflowApiErrorAlert', () => {
  it.each([true, false, undefined])('shows generic refusal copy (project-scoped: %s)', (scope) => {
    expect(
      getImportWorkflowApiErrorAlert({
        cause: {
          code: 'NODE_KIND_WRITE_DENIED',
          detail: "You can't import workflow: Python Script (write denied).",
          blocked_step_types: [
            { kind: 'script_python', label: 'Python Script', reason: 'explicit_deny', project: null },
          ],
          is_project_scoped: scope,
        },
      })
    ).toEqual({
      title: 'Cannot import as a new workflow',
      isWriteDenied: true,
      description: scope
        ? "This workflow includes one or more steps that your assigned policies don't allow you to write in this project."
        : "This workflow includes one or more steps that your assigned policies don't allow you to write.",
    })
  })

  it('maps workflow name conflict to a friendly message', () => {
    expect(
      getImportWorkflowApiErrorAlert({
        code: 'WORKFLOW_NAME_CONFLICT',
        detail: 'Workflow with name "test" already exists in this project',
      })
    ).toHaveProperty('description', IMPORT_NAME_CONFLICT_MESSAGE)
  })

  it('maps workflow definition validation errors to invalid format message', () => {
    expect(
      getImportWorkflowApiErrorAlert({
        code: 'WORKFLOW_DEFINITION_INVALID',
        detail: 'The workflow definition failed validation',
      })
    ).toHaveProperty('description', IMPORT_INVALID_FORMAT_MESSAGE)
  })

  it('maps generic validation errors to invalid format message', () => {
    expect(
      getImportWorkflowApiErrorAlert({
        code: 'VALIDATION_ERROR',
        detail: 'The provided data failed validation requirements',
      })
    ).toHaveProperty('description', IMPORT_INVALID_FORMAT_MESSAGE)
  })

  it('maps file validation errors to invalid format message', () => {
    expect(
      getImportWorkflowApiErrorAlert({
        code: 'FILE_VALIDATION_ERROR',
        detail: 'Uploaded file failed validation',
      })
    ).toHaveProperty('description', IMPORT_INVALID_FORMAT_MESSAGE)
  })

  it('maps FastAPI validation detail arrays to invalid format message', () => {
    expect(
      getImportWorkflowApiErrorAlert({
        detail: [{ loc: ['body', 'workflow_definition'], msg: 'field required', type: 'missing' }],
      })
    ).toHaveProperty('description', IMPORT_INVALID_FORMAT_MESSAGE)
  })

  it('uses default message for unknown API errors without exposing raw detail', () => {
    expect(getImportWorkflowApiErrorAlert({ detail: 'Duplicate name' })).toHaveProperty(
      'description',
      IMPORT_DEFAULT_ERROR_MESSAGE
    )
    expect(
      getImportWorkflowApiErrorAlert({ code: 'WORKFLOW_DEFINITION_WARNINGS', detail: 'has warnings' })
    ).toHaveProperty('description', IMPORT_DEFAULT_ERROR_MESSAGE)
    expect(getImportWorkflowApiErrorAlert({ detail: 'Internal server error' })).toHaveProperty(
      'description',
      IMPORT_DEFAULT_ERROR_MESSAGE
    )
  })
})

describe('getImportWorkflowFileErrorMessage', () => {
  it('preserves actionable parse error messages', () => {
    expect(getImportWorkflowFileErrorMessage(new SyntaxError('Unexpected token'))).toBe('Unexpected token')
    expect(getImportWorkflowFileErrorMessage(new Error('Unsupported schema version: "1.0.0". Expected 2.0.0'))).toBe(
      'Unsupported schema version: "1.0.0". Expected 2.0.0'
    )
  })

  it('falls back to invalid format message for non-error values', () => {
    expect(getImportWorkflowFileErrorMessage('not an error')).toBe(IMPORT_INVALID_FORMAT_MESSAGE)
    expect(getImportWorkflowFileErrorMessage(null)).toBe(IMPORT_INVALID_FORMAT_MESSAGE)
  })
})
