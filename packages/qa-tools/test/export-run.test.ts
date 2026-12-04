import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateQaPlan } from '../src/qa-plan/plan.js'
import { exportRun } from '../src/qa-run/export.js'
import type { ExportExecution } from '../src/qa-run/export.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const loader = join(packageRoot, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')
const qaPlanCli = join(packageRoot, 'src/qa-plan/cli.ts')
const qaRunCli = join(packageRoot, 'src/qa-run-cli.ts')
const planPath = join(packageRoot, 'test/fixtures/qa-plan-multiple-sources.json')
const planInput: unknown = JSON.parse(await readFile(planPath, 'utf8'))
const plan = validateQaPlan(planInput)
const scratch = await mkdtemp(join(tmpdir(), 'qa-export-test-'))
const htmlPath = join(scratch, 'plan.html')
const rendered = spawnSync(
  process.execPath,
  ['--import', loader, qaPlanCli, 'render', '--input', planPath, '--output', htmlPath],
  { encoding: 'utf8' }
)
assert.equal(rendered.status, 0, rendered.stderr)
const baseHtml = await readFile(htmlPath, 'utf8')

const results = ['pass', 'fail', 'blocked', 'needs-human'] as const
const state = Object.fromEntries(
  plan.sections.flatMap((section, si) =>
    section.checks.map((_, ii) => [
      `${si}-${ii}`,
      {
        verdict: results[ii % results.length],
        notes:
          ii === 1
            ? 'Click did not respond'
            : ii === 2
              ? 'Fixture unavailable\nPhone leg: still blocked'
              : ii === 3
                ? 'Visual judgment is needed'
                : '',
      },
    ])
  )
)

const requirements = plan.execution?.requirements ?? {}
const execution: ExportExecution = {
  results: {},
  coverage: Object.entries(requirements).map(([id, requirement]) => ({
    id,
    ...requirement,
    status: 'gap',
    decision: { kind: 'gap', reason: 'This report test does not record check evidence.' },
  })),
  sourceGaps: plan.execution?.sourceGaps ?? [],
}

try {
  await test('the typed login handoff exposes its preparation contract', () => {
    const help = spawnSync(process.execPath, ['--import', loader, qaRunCli, 'login-handoff', '--help'], {
      encoding: 'utf8',
    })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /private, one-use browser login script/)
    assert.match(help.stdout, /--cleanup/)
  })

  await test('missing zip reports how to enable QA export', async () => {
    const path = process.env['PATH']
    try {
      process.env['PATH'] = scratch
      await assert.rejects(
        exportRun({ baseHtml, plan, state, assets: [], recommendations: '', runId: 'missing-zip' }),
        /The QA run is saved\. Install zip and add it to PATH, then restart the QA server with --resume and retry \/export/
      )
    } finally {
      if (path === undefined) delete process.env['PATH']
      else process.env['PATH'] = path
    }
  })

  await test('exports the filled plan UI, all result states, and evidence into one ZIP', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==',
      'base64'
    )
    const result = await exportRun({
      baseHtml,
      plan,
      state,
      execution,
      recommendations: 'Review the failure.',
      runId: 'test-run-123',
      assets: [{ checkKey: '0-1', name: '</script> evidence.png', type: 'image/png', bytes: png }],
    })
    assert.deepEqual(result.counts, { pass: 1, fail: 1, blocked: 1, 'needs-human': 1 })
    const archive = join(scratch, 'bundle.zip')
    await writeFile(archive, result.bytes)
    const list = spawnSync('unzip', ['-Z1', archive], { encoding: 'utf8' })
    assert.equal(list.status, 0, list.stderr)
    assert.match(list.stdout, /index\.html/)
    assert.match(list.stdout, /evidence\/0001-0-1\.png/)
    const html = spawnSync('unzip', ['-p', archive, 'index.html'], { encoding: 'utf8' })
    assert.equal(html.status, 0, html.stderr)
    assert.match(html.stdout, /qa-export-data/)
    assert.match(html.stdout, /const STORAGE_KEY = 'qa-export-' \+ QA_EXPORT\.runId/)
    assert.match(html.stdout, /needs-human/)
    assert.match(html.stdout, /evidence\/0001-0-1\.png/)
    assert.equal(html.stdout.includes('</script> evidence.png'), false)
    const manifest = spawnSync('unzip', ['-p', archive, 'manifest.json'], { encoding: 'utf8' })
    const decoded: unknown = JSON.parse(manifest.stdout)
    assert.ok(typeof decoded === 'object' && decoded !== null)
    const decodedResults = 'results' in decoded && typeof decoded.results === 'object' ? decoded.results : {}
    assert.ok(decodedResults !== null && '0-2' in decodedResults)
    const report = spawnSync('unzip', ['-p', archive, 'report.md'], { encoding: 'utf8' })
    assert.match(report.stdout, /Click did not respond/)
    assert.match(report.stdout, /Fixture unavailable/)
    assert.match(report.stdout, /Source retrieval/)
    assert.match(report.stdout, /Selected behavior record 27 — PARTIAL/)
    assert.match(report.stdout, /requirement\.changed-behavior — GAP — INFERRED FROM DIFF/)
    assert.match(report.stdout, /requirement\.saved-state — GAP — FORMAL/)
    assert.match(report.stdout, /Source gap \(source\.tool-resource\)/)
    assert.match(report.stdout, /Criteria:/)
    assert.match(report.stdout, /Starting links:/)
    const prComment = spawnSync('unzip', ['-p', archive, 'pr-comment.md'], { encoding: 'utf8' })
    assert.match(prComment.stdout, /^AI-Assisted: Agentic QA Run test-run-123/)
    assert.match(prComment.stdout, /<details>\n<summary>Full plan and results \(4 checks\)<\/summary>\n\n/)
    assert.ok(prComment.stdout.includes('**Results:** ✅ 1 passed · ❌ 1 failed · 1 blocked · 1 need human review.'))
    const attention = prComment.stdout.match(/^\*\*Attention:\*\*\n\n((?:- .*(?:\n|$))+)/m)?.[1] ?? ''
    assert.match(attention, /^- FAIL:.*Click did not respond$/m)
    assert.match(attention, /^- BLOCKED:.*Fixture unavailable Phone leg: still blocked$/m)
    assert.equal((attention.match(/^- /gm) ?? []).length, 2)
    assert.equal(prComment.stdout.includes('Completed plan:'), false)
    assert.match(prComment.stdout, /source gaps across/)
    assert.match(prComment.stdout, /## Source retrieval/)
    assert.match(prComment.stdout, /## Requirement coverage/)
    assert.match(prComment.stdout, /!\[&lt;\/script&gt; evidence\.png\]\(evidence\/0001-0-1\.png\)/)
  })

  await test('omits the Attention section when there are no findings', async () => {
    const allPass = Object.fromEntries(Object.keys(state).map((key) => [key, { verdict: 'pass', notes: '' }]))
    const result = await exportRun({
      baseHtml,
      plan,
      state: allPass,
      execution,
      recommendations: '',
      runId: 'test-run-123',
      assets: [],
    })
    const archive = join(scratch, 'all-pass.zip')
    await writeFile(archive, result.bytes)
    const prComment = spawnSync('unzip', ['-p', archive, 'pr-comment.md'], { encoding: 'utf8' })
    assert.equal(prComment.status, 0, prComment.stderr)
    assert.equal(prComment.stdout.includes('**Attention:**'), false)
  })

  await test('refuses to call an unfilled plan completed', async () => {
    await assert.rejects(
      exportRun({
        baseHtml,
        plan,
        state: { '0-0': state['0-0'] },
        execution,
        recommendations: '',
        assets: [],
        runId: 'test-run-123',
      }),
      /Unrun checks/
    )
    await assert.rejects(
      exportRun({
        baseHtml,
        plan,
        state: { ...state, '0-2': { verdict: 'blocked', notes: '' } },
        execution,
        recommendations: '',
        assets: [],
        runId: 'test-run-123',
      }),
      /Observations required/
    )
  })

  await test('refuses export when the plan template no longer supports state injection', async () => {
    const changedHtml = baseHtml.replace('function loadState() {', 'function readState() {')
    await assert.rejects(
      exportRun({
        baseHtml: changedHtml,
        plan,
        state,
        execution,
        recommendations: '',
        assets: [],
        runId: 'test-run-123',
      }),
      /template marker is missing or repeated/
    )
  })
} finally {
  await rm(scratch, { recursive: true, force: true })
}
