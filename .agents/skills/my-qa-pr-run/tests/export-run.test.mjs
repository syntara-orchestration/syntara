import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { exportRun } from '../scripts/export-run.mjs'

const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..')
const planPath = join(repo, 'packages/skill-tools/examples/qa-plan-multiple-sources.json')
const plan = JSON.parse(await readFile(planPath, 'utf8'))
const scratch = await mkdtemp(join(tmpdir(), 'qa-export-test-'))
const htmlPath = join(scratch, 'plan.html')
const rendered = spawnSync(join(repo, 'bin/qa-plan'), ['render', '--input', planPath, '--output', htmlPath], { encoding: 'utf8' })
assert.equal(rendered.status, 0, rendered.stderr)
const baseHtml = await readFile(htmlPath, 'utf8')
const state = Object.fromEntries(plan.sections.flatMap((section, si) => section.checks.map((_, ii) => [`${si}-${ii}`, {
  verdict: ['pass', 'fail', 'blocked', 'needs-human'][ii],
  notes: ii === 1 ? 'Click did not respond' : ii === 2 ? 'Fixture unavailable' : ii === 3 ? 'Visual judgment is needed' : ''
}])))
const execution = {
  results: {},
  coverage: Object.entries(plan.execution.requirements).map(([id, requirement]) => ({
    id, ...requirement, status: 'gap', decision: { kind: 'gap', reason: 'This report test does not record check evidence.' }
  })),
  sourceGaps: plan.execution.sourceGaps
}

try {
  await test('moved login helper can still load its plan fixture preflight', () => {
    const help = spawnSync('python3', [join(repo, '.agents/skills/my-qa-pr-run/scripts/prepare_browser_login.py'), '--help'], { encoding: 'utf8' })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /short-lived local browser login handoff/)
  })

  await test('exports the filled plan UI, all result states, and evidence into one ZIP', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64')
    const result = await exportRun({ baseHtml, plan, state, execution, recommendations: 'Review the failure.', runId: 'test-run-123', assets: [{ checkKey: '0-1', name: '</script> evidence.png', type: 'image/png', bytes: png }] })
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
    const decoded = JSON.parse(manifest.stdout)
    assert.equal(decoded.results['0-2'].verdict, 'blocked')
    assert.equal(decoded.checks[2].id, plan.sections[0].checks[2].id)
    assert.deepEqual(decoded.checks[2].criteriaMapping, plan.sections[0].checks[2].criteriaMapping)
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
    assert.match(prComment.stdout, /test-run-123/)
    assert.match(prComment.stdout, /<details>\n<summary>Full plan and results \(4 checks\)<\/summary>\n\n/)
    assert.ok(prComment.stdout.includes('**Results:** ✅ 1 passed · ❌ 1 failed · 1 blocked · 1 need human review.'))
    const attention = prComment.stdout.match(/^\*\*Attention:\*\* (.+)$/m)?.[1] || ''
    assert.match(attention, /FAIL:.*Click did not respond/)
    assert.equal(attention.includes(plan.sections[0].checks[1].id), false)
    assert.equal(prComment.stdout.includes('Completed plan:'), false)
    assert.match(prComment.stdout, /source gaps across/)
    assert.match(prComment.stdout, /!\[&lt;\/script&gt; evidence\.png\]\(evidence\/0001-0-1\.png\)/)
  })

  await test('refuses to call an unfilled plan completed', async () => {
    await assert.rejects(exportRun({ baseHtml, plan, state: { '0-0': state['0-0'] }, execution, recommendations: '', assets: [], runId: 'test-run-123' }), /Unrun checks/)
    await assert.rejects(exportRun({ baseHtml, plan, state: { ...state, '0-2': { verdict: 'blocked', notes: '' } }, execution, recommendations: '', assets: [], runId: 'test-run-123' }), /Observations required/)
  })
  await test('refuses export when the plan template no longer supports state injection', async () => {
    const changedHtml = baseHtml.replace('function loadState() {', 'function readState() {')
    await assert.rejects(exportRun({ baseHtml: changedHtml, plan, state, execution, recommendations: '', assets: [], runId: 'test-run-123' }), /template marker is missing or repeated/)
  })
} finally {
  await rm(scratch, { recursive: true, force: true })
}
