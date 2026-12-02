import { execFileSync } from 'node:child_process'
import { basename } from 'node:path'

/**
 * The contributor tooling keeps one language per job:
 *   - TypeScript for maintainable tool code
 *   - `.mjs` only for configuration or generated output
 *   - `.js` only for the generated browser overlay
 *   - Python only for the three narrow backend bridges
 */
const SCOPE = ['bin', 'packages', '.agents/skills', 'scripts'] as const

const ALLOWED_PYTHON = new Set([
  'packages/syn/src/compat-probe.py',
  '.agents/skills/my-qa-test-plan/scripts/seed_syntara_qa.py',
  '.agents/skills/my-qa-test-plan/scripts/run_syntara_qa_fixture.py',
])

const ALLOWED_JAVASCRIPT = new Set(['.agents/skills/my-qa-pr-run/scripts/agent_input_overlay.js'])

/** Runtime `.mjs` files that the next migration slice deletes. */
const PENDING_REMOVAL = new Set([
  '.agents/skills/my-qa-pr-run/scripts/browser-session.mjs',
  '.agents/skills/my-qa-pr-run/scripts/export-run.mjs',
  '.agents/skills/my-qa-pr-run/scripts/live-plan-server.mjs',
  '.agents/skills/my-qa-pr-run/scripts/live-viewports.mjs',
  '.agents/skills/my-qa-pr-run/scripts/run-file-transfer.mjs',
  '.agents/skills/my-qa-pr-run/scripts/run-module.mjs',
  '.agents/skills/my-qa-pr-run/scripts/run-store.mjs',
])

function trackedFiles(): string[] {
  const output = execFileSync('git', ['ls-files', '--', ...SCOPE], { encoding: 'utf8' })
  return output.split('\n').filter((file) => file.length > 0)
}

function isConfigurationScript(file: string): boolean {
  const name = basename(file)
  return name.endsWith('.config.mjs') || name.endsWith('.config.cjs')
}

function main(): number {
  const violations: string[] = []
  for (const file of trackedFiles()) {
    if (file.endsWith('.py') && !ALLOWED_PYTHON.has(file)) {
      violations.push(
        `${file}: new Python runtime script (add it to the documented backend bridges or port it to TypeScript)`
      )
    } else if (
      (file.endsWith('.mjs') || file.endsWith('.cjs')) &&
      !isConfigurationScript(file) &&
      !PENDING_REMOVAL.has(file)
    ) {
      violations.push(`${file}: new .mjs runtime script (use TypeScript; keep .mjs for configuration only)`)
    } else if (file.endsWith('.js') && !ALLOWED_JAVASCRIPT.has(file)) {
      violations.push(`${file}: new .js runtime script (only the generated browser overlay may be .js)`)
    }
  }
  if (violations.length > 0) {
    process.stderr.write(`Unapproved runtime scripts:\n${violations.map((line) => `  - ${line}`).join('\n')}\n`)
    return 1
  }
  process.stdout.write('Language boundaries are clean.\n')
  return 0
}

process.exitCode = main()
