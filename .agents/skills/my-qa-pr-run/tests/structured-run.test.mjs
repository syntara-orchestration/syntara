import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const server = fileURLToPath(new URL('../scripts/live-plan-server.mjs', import.meta.url))
const example = new URL('../../../../packages/skill-tools/examples/qa-plan-multiple-sources.json', import.meta.url)

test('structured live runs require both viewports, recover checkpoints, and tie publication to the reviewed bundle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-structured-test-'))
  const input = join(dir, 'plan.json')
  const plan = JSON.parse(await readFile(example, 'utf8'))
  const checks = plan.sections.flatMap(section => section.checks)
  const [ui, blocked, ...backend] = checks
  plan.execution.runtime.identity = 'fixture-revision'
  plan.execution.runtime.evidence = 'Local build fixture served this revision'
  blocked.state = { kind: 'persisted', fixture: { id: 'worker', status: 'blocked', evidence: 'Worker unavailable' } }
  plan.execution.prerequisites.worker = { probe: 'Verify the local worker through its workflow page' }
  plan.execution.checks = Object.fromEntries(checks.map(check => [check.id, {
    kind: backend.includes(check) ? 'backend' : 'ui', prerequisites: check === blocked ? ['worker'] : []
  }]))
  const followUp = {
    ...ui, id: 'verify-reload', text: 'Verify selection after reload',
    steps: ['Open the workflow.', 'Reload the workflow page.'],
    expected: 'The same workflow remains selected.', criteriaMapping: ['requirement.saved-state']
  }
  const raw = JSON.stringify(plan)
  await writeFile(input, raw)
  let child
  let origin
  let directory

  async function start(...extra) {
    const processHandle = spawn(process.execPath, [server, input, 'http://127.0.0.1:5173/', ...extra], {
      env: { ...process.env, QA_RUN_STATE_DIR: dir, QA_RUN_RUNTIME_IDENTITY: 'fixture-revision', QA_PLAN_PROTOTYPE_PORT: '0' }
    })
    child = processHandle
    let stderr = ''
    processHandle.stderr.on('data', chunk => { stderr += chunk })
    let output = ''
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${stderr}`)), 10000)
      processHandle.stdout.on('data', chunk => {
        output += chunk
        const match = /Live view: (http:\/\/127\.0\.0\.1:\d+)\/watch/.exec(output)
        if (match) {
          clearTimeout(timer)
          origin = match[1]
          directory = /Run directory: (.+)/.exec(output)[1]
          resolve()
        }
      })
      processHandle.once('exit', code => {
        clearTimeout(timer)
        reject(new Error(`Server exited ${code}: ${stderr}`))
      })
    })
  }
  async function stop() {
    if (!child || child.exitCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  }
  const submit = (event, status = 200) => fetch(origin + '/run/events', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(event)
  }).then(async response => {
    const body = await response.json()
    assert.equal(response.status, status, JSON.stringify(body))
    return body
  })
  const result = (check, leg, viewport, evidenceIds = []) => ({
    type: 'result', checkId: check.id, leg, viewport, verdict: 'pass',
    observation: 'The workflow was visible.', evidenceIds
  })
  const exportRefused = async reason => {
    const response = await fetch(origin + '/export')
    assert.equal(response.status, 409)
    assert.match((await response.json()).reason, reason)
  }
  const exportBundle = async () => {
    const response = await fetch(origin + '/export')
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }

  try {
    await start()
    await submit(result(ui, 'phone', { width: 1280, height: 800 }), 400)
    const evidenceResponse = await fetch(origin + '/asset?checkId=' + ui.id + '&name=desktop.png&leg=desktop', {
      method: 'POST', headers: { origin, 'content-type': 'image/png' },
      body: Buffer.from('89504e470d0a1a0a', 'hex')
    })
    assert.equal(evidenceResponse.status, 200)
    const evidenceId = (await evidenceResponse.json()).id
    await submit(result(ui, 'desktop', { width: 1280, height: 800 }, [evidenceId]))
    await exportRefused(/Pending check: .*\/phone/)
    await submit({ type: 'prerequisite', id: 'worker', outcome: 'blocked', evidence: 'Worker did not respond' })
    const initial = await fetch(origin + '/run').then(response => response.json())
    for (const check of backend) await submit(result(check, 'backend', null))
    await submit({ type: 'supplement', requirementId: 'requirement.saved-state', check: followUp, kind: 'ui', prerequisites: [] })
    await submit({ type: 'supplement', requirementId: 'requirement.saved-state', check: { ...followUp, id: 'another-reload' }, kind: 'ui', prerequisites: [] }, 400)
    assert.match(await fetch(origin + '/').then(response => response.text()), /Verify selection after reload/)
    await submit(result(followUp, 'desktop', { width: 1280, height: 800 }))
    assert.equal(await readFile(join(directory, 'plan.json'), 'utf8'), raw)
    await stop()

    await writeFile(input, raw + '\n')
    await assert.rejects(start('--resume', directory), /planSha256 differs/)
    await writeFile(input, raw)
    await start('--resume', directory)
    const resumed = await fetch(origin + '/run').then(response => response.json())
    assert.equal(resumed.identity.runId, initial.identity.runId)
    assert.equal(resumed.results[ui.id][0].viewport.width, 1280)
    assert.equal((await fetch(origin + '/asset/' + evidenceId)).status, 200)
    await submit(result(ui, 'phone', { width: 390, height: 844 }, [evidenceId]), 400)
    await submit(result(ui, 'phone', { width: 390, height: 844 }))
    assert.equal(resumed.results[followUp.id][0].leg, 'desktop')
    await submit(result(followUp, 'phone', { width: 390, height: 844 }))
    await exportRefused(/Fresh-eyes review required/)
    await submit({
      type: 'review', reviewer: 'independent', reason: 'Shared worker unavailable', probes: ['Confirmed the same worker is unavailable from the workflow page.'],
      findings: resumed.results[blocked.id].map(({ checkId, leg, verdict, observation }) => ({ checkId, leg, verdict, observation }))
    })
    await exportRefused(/Audit coverage/)
    await submit({
      type: 'coverage', requirementId: 'requirement.changed-behavior',
      decision: { kind: 'ci', headSha: 'b'.repeat(40), jobUrl: plan.pr.url.url, assertion: 'The smoke test exercises reachability.' }
    }, 400)
    await submit({
      type: 'coverage', requirementId: 'requirement.changed-behavior',
      decision: { kind: 'checks', checkIds: plan.execution.requirements['requirement.changed-behavior'].checkIds, evidence: 'Opened the changed behavior in each planned state.' }
    })
    await submit({
      type: 'coverage', requirementId: 'requirement.saved-state',
      decision: { kind: 'checks', checkIds: [followUp.id], evidence: 'Both viewport follow-ups verified that selection persisted after reload.' }
    })
    await submit({
      type: 'timing', phase: 'browser', operation: 'waitFor', outcome: 'timeout',
      startedAt: '2026-01-01T00:01:00Z', endedAt: '2026-01-01T00:01:00.100Z', durationMs: 100, checkId: ui.id, leg: 'desktop'
    })
    const bytes = await exportBundle()
    assert.deepEqual(await exportBundle(), bytes)
    const bundleSha256 = createHash('sha256').update(bytes).digest('hex')
    await submit({
      type: 'publication-selection', bundleSha256,
      targets: [{ targetId: 'selected.destination', targetIdentity: 'Selected test destination' }]
    })
    const publication = {
      type: 'publication', targetId: 'selected.destination', targetIdentity: 'Selected test destination', bundleSha256,
      result: { outcome: 'verified', remoteId: 'attachment-1', evidence: 'Verified remote content hash.' }
    }
    await submit({ ...publication, bundleSha256: '1'.repeat(64) }, 400)
    await submit(publication)
    await submit(result(ui, 'phone', { width: 390, height: 844 }), 400)
    const summary = await fetch(origin + '/run/summary').then(response => response.json())
    assert.equal(summary.timeoutMs, 100)
    assert.equal(summary.completedCheckLegs, checks.length + 4)
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8')), summary)
  } finally {
    await stop()
    await rm(dir, { force: true, recursive: true })
  }
})
