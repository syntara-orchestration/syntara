import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateQaPlan } from '../src/qa-plan/plan.js'
import type { QaPlan } from '../src/qa-plan/plan.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const loader = join(packageRoot, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')
const qaRunCli = join(packageRoot, 'src/qa-run-cli.ts')
const example = join(packageRoot, 'test/fixtures/qa-plan-multiple-sources.json')

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown): JsonRecord {
  if (!isRecord(value)) throw new Error('Expected a JSON object')
  return value
}

await test('structured live runs require both viewports, recover checkpoints, and tie publication to the reviewed bundle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-structured-test-'))
  const input = join(dir, 'plan.json')
  const parsed: unknown = JSON.parse(await readFile(example, 'utf8'))
  const plan: QaPlan = validateQaPlan(parsed)
  const execution = plan.execution
  if (execution === undefined) throw new Error('The example plan must carry structured execution data')
  const checks = plan.sections.flatMap((section) => section.checks)
  const [ui, blocked, ...backend] = checks
  if (ui === undefined || blocked === undefined) throw new Error('The example plan needs at least two checks')
  execution.runtime.identity = 'fixture-revision'
  execution.runtime.evidence = 'Local build fixture served this revision'
  blocked.state = { kind: 'persisted', fixture: { id: 'worker', status: 'blocked', evidence: 'Worker unavailable' } }
  execution.prerequisites['worker'] = { probe: 'Verify the local worker through its workflow page' }
  execution.checks = Object.fromEntries(
    checks.map((check) => [
      check.id,
      {
        kind: backend.includes(check) ? 'backend' : 'ui',
        prerequisites: check === blocked ? ['worker'] : [],
      },
    ])
  )
  const followUp = {
    ...ui,
    id: 'verify-reload',
    text: 'Verify selection after reload',
    steps: ['Open the workflow.', 'Reload the workflow page.'],
    expected: 'The same workflow remains selected.',
    criteriaMapping: ['requirement.saved-state'],
  }
  const raw = JSON.stringify(plan)
  await writeFile(input, raw)
  let child: ChildProcess | undefined
  let origin = ''
  let directory = ''
  let stderr = ''

  async function start(extra: readonly string[] = [], path = process.env['PATH']): Promise<void> {
    stderr = ''
    const processHandle = spawn(
      process.execPath,
      ['--import', loader, qaRunCli, 'serve', input, 'http://127.0.0.1:5173/', ...extra],
      {
        env: {
          ...process.env,
          PATH: path,
          QA_RUN_STATE_DIR: dir,
          QA_RUN_RUNTIME_IDENTITY: 'fixture-revision',
          QA_PLAN_PROTOTYPE_PORT: '0',
        },
      }
    )
    child = processHandle
    processHandle.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    let output = ''
    return new Promise((resolveStart, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${stderr}`)), 15000)
      processHandle.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString()
        const match = /Live view: (http:\/\/127\.0\.0\.1:\d+)\/watch/.exec(output)
        if (match !== null) {
          clearTimeout(timer)
          origin = match[1] ?? ''
          directory = /Run directory: (.+)/.exec(output)?.[1]?.trim() ?? ''
          resolveStart()
        }
      })
      processHandle.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`Server exited ${String(code)}: ${stderr}`))
      })
    })
  }
  async function stop(): Promise<void> {
    if (child === undefined || child.exitCode !== null) return
    const exited = once(child, 'close')
    child.kill()
    await exited
  }
  const submit = async (event: unknown, status = 200): Promise<JsonRecord> => {
    const response = await fetch(`${origin}/run/events`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(event),
    })
    const body: unknown = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return requireRecord(body)
  }
  const result = (
    check: { id: string },
    leg: string,
    viewport: { width: number; height: number } | null,
    evidenceIds: string[] = []
  ): JsonRecord => ({
    type: 'result',
    checkId: check.id,
    leg,
    viewport,
    verdict: 'pass',
    observation: 'The workflow was visible.',
    evidenceIds,
  })
  const exportRefused = async (reason: RegExp): Promise<void> => {
    const response = await fetch(`${origin}/export`)
    assert.equal(response.status, 409)
    const body = requireRecord(await response.json())
    assert.match(typeof body['reason'] === 'string' ? body['reason'] : '', reason)
  }
  const exportBundle = async (): Promise<Buffer> => {
    const response = await fetch(`${origin}/export`)
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }

  try {
    await start([], dir)
    assert.equal((await fetch(`${origin}/state`)).status, 200)
    await stop()
    assert.match(stderr, /Warning: QA bundle export requires zip/)
    assert.match(stderr, /Warning: QA video requires ffmpeg/)
    await start(['--resume', directory])
    const statusMessage = 'Clicked Save… ✅\nViewing A & B'
    const frameUrl = new URL('/live/frame', origin)
    frameUrl.search = new URLSearchParams({ width: '1280', height: '800', message: statusMessage }).toString()
    const frameResponse = await fetch(frameUrl, {
      method: 'POST',
      headers: { origin, 'content-type': 'image/jpeg' },
      body: Buffer.from('ffd8ff', 'hex'),
    })
    assert.equal(frameResponse.status, 200)
    const liveStatus = await fetch(`${origin}/live/status`)
    assert.equal(liveStatus.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(liveStatus.headers.get('x-content-type-options'), 'nosniff')
    const liveStatusBody = await liveStatus.text()
    assert.match(liveStatusBody, /Viewing A \\u0026 B/)
    assert.equal(requireRecord(JSON.parse(liveStatusBody))['message'], statusMessage)
    await submit(result(ui, 'phone', { width: 1280, height: 800 }), 400)
    const evidenceResponse = await fetch(`${origin}/asset?checkId=${ui.id}&name=desktop.png&leg=desktop`, {
      method: 'POST',
      headers: { origin, 'content-type': 'image/png' },
      body: Buffer.from('89504e470d0a1a0a', 'hex'),
    })
    assert.equal(evidenceResponse.status, 200)
    const evidenceBody = requireRecord(await evidenceResponse.json())
    const evidenceId = typeof evidenceBody['id'] === 'string' ? evidenceBody['id'] : ''
    await submit(result(ui, 'desktop', { width: 1280, height: 800 }, [evidenceId]))
    await exportRefused(/Pending check: .*\/phone/)
    await submit({ type: 'prerequisite', id: 'worker', outcome: 'blocked', evidence: 'Worker did not respond' })
    const initial = requireRecord(
      await fetch(`${origin}/run`).then(async (response): Promise<unknown> => response.json())
    )
    for (const check of backend) await submit(result(check, 'backend', null))
    await submit({
      type: 'supplement',
      requirementId: 'requirement.saved-state',
      check: followUp,
      kind: 'ui',
      prerequisites: [],
    })
    await submit(
      {
        type: 'supplement',
        requirementId: 'requirement.saved-state',
        check: { ...followUp, id: 'another-reload' },
        kind: 'ui',
        prerequisites: [],
      },
      400
    )
    assert.match(await fetch(`${origin}/`).then(async (response) => response.text()), /Verify selection after reload/)
    await submit(result(followUp, 'desktop', { width: 1280, height: 800 }))
    assert.equal(await readFile(join(directory, 'plan.json'), 'utf8'), raw)
    await stop()

    await writeFile(input, `${raw}\n`)
    await assert.rejects(start(['--resume', directory]), /planSha256 differs/)
    await writeFile(input, raw)
    await start(['--resume', directory])
    const resumed = requireRecord(
      await fetch(`${origin}/run`).then(async (response): Promise<unknown> => response.json())
    )
    const initialIdentity = requireRecord(initial['identity'])
    const resumedIdentity = requireRecord(resumed['identity'])
    assert.equal(resumedIdentity['runId'], initialIdentity['runId'])
    const resumedResults = requireRecord(resumed['results'])
    const uiResults = resumedResults[ui.id]
    assert.ok(Array.isArray(uiResults))
    const firstUi = requireRecord(uiResults[0])
    const firstViewport = requireRecord(firstUi['viewport'])
    assert.equal(firstViewport['width'], 1280)
    const servedEvidence = await fetch(`${origin}/asset/${evidenceId}`)
    assert.equal(servedEvidence.status, 200)
    assert.equal(servedEvidence.headers.get('content-type'), 'image/png')
    assert.equal(servedEvidence.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(servedEvidence.headers.get('content-security-policy'), "default-src 'none'; sandbox")
    assert.deepEqual(Buffer.from(await servedEvidence.arrayBuffer()), Buffer.from('89504e470d0a1a0a', 'hex'))
    await submit(result(ui, 'phone', { width: 390, height: 844 }, [evidenceId]), 400)
    await submit(result(ui, 'phone', { width: 390, height: 844 }))
    const followUpResults = resumedResults[followUp.id]
    assert.ok(Array.isArray(followUpResults))
    assert.equal(requireRecord(followUpResults[0])['leg'], 'desktop')
    await submit(result(followUp, 'phone', { width: 390, height: 844 }))
    await exportRefused(/Fresh-eyes review required/)
    const blockedResults = resumedResults[blocked.id]
    assert.ok(Array.isArray(blockedResults))
    await submit({
      type: 'review',
      reviewer: 'independent',
      reason: 'Shared worker unavailable',
      probes: ['Confirmed the same worker is unavailable from the workflow page.'],
      findings: blockedResults.map((item) => {
        const entry = requireRecord(item)
        return {
          checkId: entry['checkId'],
          leg: entry['leg'],
          verdict: entry['verdict'],
          observation: entry['observation'],
        }
      }),
    })
    await exportRefused(/Audit coverage/)
    await submit(
      {
        type: 'coverage',
        requirementId: 'requirement.changed-behavior',
        decision: {
          kind: 'ci',
          headSha: 'b'.repeat(40),
          jobUrl: plan.pr.url.url,
          assertion: 'The smoke test exercises reachability.',
        },
      },
      400
    )
    await submit({
      type: 'coverage',
      requirementId: 'requirement.changed-behavior',
      decision: {
        kind: 'checks',
        checkIds: execution.requirements['requirement.changed-behavior']?.checkIds ?? [],
        evidence: 'Opened the changed behavior in each planned state.',
      },
    })
    await submit({
      type: 'coverage',
      requirementId: 'requirement.saved-state',
      decision: {
        kind: 'checks',
        checkIds: [followUp.id],
        evidence: 'Both viewport follow-ups verified that selection persisted after reload.',
      },
    })
    await submit({
      type: 'timing',
      phase: 'browser',
      operation: 'waitFor',
      outcome: 'timeout',
      startedAt: '2026-01-01T00:01:00Z',
      endedAt: '2026-01-01T00:01:00.100Z',
      durationMs: 100,
      checkId: ui.id,
      leg: 'desktop',
    })
    const bytes = await exportBundle()
    assert.deepEqual(await exportBundle(), bytes)
    const bundleSha256 = createHash('sha256').update(bytes).digest('hex')
    await submit({
      type: 'publication-selection',
      bundleSha256,
      targets: [{ targetId: 'selected.destination', targetIdentity: 'Selected test destination' }],
    })
    const publication = {
      type: 'publication',
      targetId: 'selected.destination',
      targetIdentity: 'Selected test destination',
      bundleSha256,
      result: { outcome: 'verified', remoteId: 'attachment-1', evidence: 'Verified remote content hash.' },
    }
    await submit({ ...publication, bundleSha256: '1'.repeat(64) }, 400)
    await submit(publication)
    await submit(result(ui, 'phone', { width: 390, height: 844 }), 400)
    const summary = requireRecord(
      await fetch(`${origin}/run/summary`).then(async (response): Promise<unknown> => response.json())
    )
    assert.equal(summary['timeoutMs'], 100)
    assert.equal(summary['completedCheckLegs'], checks.length + 4)
    const savedSummary: unknown = JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'))
    assert.deepEqual(savedSummary, summary)
  } finally {
    await stop()
    await rm(dir, { force: true, recursive: true })
  }
})
