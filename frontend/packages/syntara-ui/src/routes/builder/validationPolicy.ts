import type { ValidationError } from './builderReducer'

/** Count findings that block publish; warnings block unless classified as advisory. */
export function countBlockingValidationErrors(findings: readonly ValidationError[]): number {
  return findings.filter((finding) => finding.blocksPublish !== false).length
}
