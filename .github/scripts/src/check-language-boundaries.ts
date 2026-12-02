import { execFileSync } from 'node:child_process'
import { basename, extname } from 'node:path'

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
  '.agents/skills/qa-test-plan/scripts/seed_syntara_qa.py',
  '.agents/skills/qa-test-plan/scripts/run_syntara_qa_fixture.py',
])

const ALLOWED_JAVASCRIPT = new Set(['.agents/skills/qa-pr-run/scripts/agent_input_overlay.js'])

/** Python bridge tests stay in Python. */
function isPythonTest(file: string): boolean {
  return basename(file).startsWith('test_') && /(^|\/)tests?\//.test(file)
}

function trackedFiles(): string[] {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const output = execFileSync('git', ['-C', root, 'ls-files', '--', ...SCOPE], { encoding: 'utf8' })
  return output.split('\n').filter((file) => file.length > 0)
}

function isConfigurationScript(file: string): boolean {
  const name = basename(file)
  return name.endsWith('.config.mjs') || name.endsWith('.config.cjs')
}

function main(): number {
  const violations: string[] = []
  for (const file of trackedFiles()) {
    if (file.endsWith('.py') && !ALLOWED_PYTHON.has(file) && !isPythonTest(file)) {
      violations.push(
        `${file}: new Python runtime script (add it to the documented backend bridges or port it to TypeScript)`
      )
    } else if ((file.endsWith('.mjs') || file.endsWith('.cjs')) && !isConfigurationScript(file)) {
      violations.push(`${file}: new ${extname(file)} runtime script (use TypeScript; keep .mjs for configuration only)`)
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
