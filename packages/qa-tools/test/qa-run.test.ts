import assert from 'node:assert/strict'
import test from 'node:test'
import { createQaRun } from '../src/qa-run/engine.js'
import { QaEventSchema, QaExecutionSchema } from '../src/qa-run/contracts.js'

const headSha = '0123456789abcdef0123456789abcdef01234567'
const bundleSha256 = 'a'.repeat(64)
const execution = QaExecutionSchema.parse({
  schemaVersion: 2,
  runtime: { headSha, identity: 'Verified local runtime', evidence: 'The local app reports the selected build.' },
  checks: { 'check.one': { kind: 'backend', prerequisites: [] } },
  prerequisites: {},
  requirements: {
    'requirement.one': {
      text: 'The selected behavior works.',
      basis: 'inferred-from-diff',
      sourceIds: ['source.diff'],
      checkIds: ['check.one'],
    },
  },
  sourceGaps: [],
})

function completedRun(targets: Array<{ targetId: string; targetIdentity: string }> = []) {
  const run = createQaRun(execution, headSha)
  run.apply(
    {
      type: 'result',
      checkId: 'check.one',
      leg: 'backend',
      verdict: 'pass',
      observation: 'The expected response was returned.',
      viewport: null,
      evidenceIds: [],
    },
    () => {}
  )
  run.apply(
    {
      type: 'coverage',
      requirementId: 'requirement.one',
      decision: { kind: 'checks', checkIds: ['check.one'], evidence: 'The check asserts the selected behavior.' },
    },
    () => {}
  )
  run.apply({ type: 'export', bundleSha256 }, () => {})
  if (targets.length > 0) run.apply({ type: 'publication-selection', bundleSha256, targets }, () => {})
  return run
}

await test('local-only remains distinct and user-selected destinations have open identifiers', () => {
  assert.equal(createQaRun(execution, headSha).snapshot().publication.status, 'local-only')
  const target = { targetId: 'selected-tool.destination-1', targetIdentity: 'Destination selected for this run' }
  const event = QaEventSchema.parse({
    type: 'publication',
    ...target,
    bundleSha256,
    result: {
      outcome: 'verified',
      remoteId: 'record-42',
      evidence: 'Read the report back from the selected destination.',
    },
  })
  const run = completedRun([target])
  run.apply(event, () => {})
  assert.equal(run.snapshot().publication.status, 'complete')
  assert.equal(Object.keys(run.snapshot().publication.receipts).length, 1)
})

await test('a structured UI check runs and reports only its selected viewport legs', () => {
  const selectedExecution = QaExecutionSchema.parse({
    ...execution,
    checks: { 'check.one': { kind: 'ui', prerequisites: [], legs: ['desktop'] } },
  })
  const run = createQaRun(selectedExecution, headSha)
  run.apply(
    {
      type: 'result',
      checkId: 'check.one',
      leg: 'desktop',
      verdict: 'pass',
      observation: 'The selected desktop state behaved as expected.',
      viewport: { width: 1280, height: 800 },
      evidenceIds: [],
    },
    () => {}
  )
  assert.throws(
    () =>
      run.apply(
        {
          type: 'result',
          checkId: 'check.one',
          leg: 'phone',
          verdict: 'pass',
          observation: 'This leg was not selected.',
          viewport: { width: 390, height: 844 },
          evidenceIds: [],
        },
        () => {}
      ),
    /Unexpected leg: check.one\/phone/
  )
  run.apply(
    {
      type: 'coverage',
      requirementId: 'requirement.one',
      decision: {
        kind: 'checks',
        checkIds: ['check.one'],
        evidence: 'The selected desktop check covers this criterion.',
      },
    },
    () => {}
  )
  run.apply({ type: 'export', bundleSha256 }, () => {})
  assert.equal(run.snapshot().results['check.one']?.length, 1)
  assert.equal(
    run.summary('00000000-0000-4000-8000-000000000001', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z')
      .completedCheckLegs,
    1
  )
})

await test('multiple selected destinations report partial and unknown outcomes accurately', () => {
  const firstTarget = { targetId: 'destination.first', targetIdentity: 'First selected destination' }
  const secondTarget = { targetId: 'destination.second', targetIdentity: 'Second selected destination' }
  const run = completedRun([firstTarget, secondTarget])
  assert.equal(run.snapshot().publication.status, 'not-started')
  run.apply(
    {
      type: 'publication',
      ...firstTarget,
      bundleSha256,
      result: { outcome: 'verified', remoteId: 'record-1', evidence: 'Read back and matched the run ID.' },
    },
    () => {}
  )
  assert.equal(run.snapshot().publication.status, 'partial')
  run.apply(
    {
      type: 'publication',
      ...secondTarget,
      bundleSha256,
      result: { outcome: 'blocked', evidence: 'The selected tool denied the write.' },
    },
    () => {}
  )
  assert.equal(run.snapshot().publication.status, 'partial')

  const uncertainTarget = {
    targetId: 'destination.uncertain',
    targetIdentity: 'Selected destination with uncertain result',
  }
  const retry = completedRun([uncertainTarget])
  retry.apply(
    {
      type: 'publication',
      ...uncertainTarget,
      bundleSha256,
      result: { outcome: 'unknown', evidence: 'The write response was lost; reconciliation is pending.' },
    },
    () => {}
  )
  assert.equal(retry.snapshot().publication.status, 'unknown')
})

await test('unselected destinations cannot receive receipts', () => {
  const run = completedRun([{ targetId: 'selected.destination', targetIdentity: 'Selected destination' }])
  assert.throws(
    () =>
      run.apply(
        {
          type: 'publication',
          targetId: 'other.destination',
          targetIdentity: 'Unselected destination',
          bundleSha256,
          result: { outcome: 'verified', remoteId: 'record-2', evidence: 'A readback was attempted.' },
        },
        () => {}
      ),
    /was not selected/
  )
})
