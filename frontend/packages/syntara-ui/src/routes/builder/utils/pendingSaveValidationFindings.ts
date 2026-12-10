import type { ValidationError } from '../builderReducer'

const STORAGE_KEY_PREFIX = 'builder:pending-save-validation:'

export function stashPendingSaveValidationFindings(workflowId: string, errors: ValidationError[]): void {
  if (errors.length === 0) return
  try {
    sessionStorage.setItem(`${STORAGE_KEY_PREFIX}${workflowId}`, JSON.stringify(errors))
  } catch {
    // Best-effort only: save/navigation must succeed even when storage is unavailable.
  }
}

export function takePendingSaveValidationFindings(workflowId: string): ValidationError[] | null {
  const raw = sessionStorage.getItem(`${STORAGE_KEY_PREFIX}${workflowId}`)
  if (!raw) return null
  sessionStorage.removeItem(`${STORAGE_KEY_PREFIX}${workflowId}`)
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed as ValidationError[]
  } catch {
    return null
  }
}
