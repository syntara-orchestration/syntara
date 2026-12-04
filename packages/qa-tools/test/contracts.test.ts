import assert from 'node:assert/strict'
import test from 'node:test'
import {
  QaEventSchema,
  QaExecutionSchema,
  QaJournalEntrySchema,
  QaRunIdentitySchema,
  QaTimingSummarySchema,
} from '../src/qa-run/contracts.js'

const headSha = '0123456789abcdef0123456789abcdef01234567'
const digest = 'a'.repeat(64)
const runId = '00000000-0000-4000-8000-000000000001'

const execution = {
  schemaVersion: 2,
  runtime: { headSha, identity: 'Verified local runtime', evidence: 'The local app reports the selected build.' },
  checks: { 'check.one': { kind: 'ui', prerequisites: [] } },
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
} as const

/**
 * The on-disk event journal and identity files are compatibility contracts with
 * existing local runs. Their schema versions and event discriminants must not
 * change without a migration that can read the old format.
 */
await test('documented schema versions remain fixed', () => {
  assert.equal(QaExecutionSchema.parse(execution).schemaVersion, 2)
  assert.equal(
    QaJournalEntrySchema.parse({
      schemaVersion: 1,
      runId,
      recordedAt: '2025-01-02T03:04:05.000Z',
      event: { type: 'recommendations', text: 'Keep the run local.' },
    }).schemaVersion,
    1
  )
  assert.equal(
    QaRunIdentitySchema.parse({
      schemaVersion: 1,
      runId,
      prUrl: 'https://example.test/pull/1',
      headSha,
      planSha256: digest,
      appUrl: 'http://localhost:5173',
      runtimeIdentity: 'Verified local runtime',
      createdAt: '2025-01-02T03:04:05.000Z',
    }).schemaVersion,
    1
  )
  assert.equal(
    QaTimingSummarySchema.parse({
      schemaVersion: 1,
      runId,
      elapsedMs: 1,
      humanApprovalMs: 0,
      measuredActiveMs: 1,
      overlappingPhaseMs: 0,
      timeoutMs: 0,
      retryMs: 0,
      completedCheckLegs: 1,
      phases: { browser: { calls: 1, durationMs: 1 } },
    }).schemaVersion,
    1
  )
})

await test('older or newer schema versions are rejected instead of being coerced', () => {
  assert.throws(() => QaExecutionSchema.parse({ ...execution, schemaVersion: 1 }), /schemaVersion/i)
  assert.throws(
    () =>
      QaJournalEntrySchema.parse({
        schemaVersion: 2,
        runId,
        recordedAt: '2025-01-02T03:04:05.000Z',
        event: { type: 'recommendations', text: 'Keep the run local.' },
      }),
    /schemaVersion/i
  )
})

await test('viewport legs are optional for legacy UI checks and restricted to unique UI legs', () => {
  assert.equal(QaExecutionSchema.parse(execution).checks['check.one']?.legs, undefined)
  assert.deepEqual(
    QaExecutionSchema.parse({
      ...execution,
      checks: { 'check.one': { kind: 'ui', prerequisites: [], legs: ['phone'] } },
    }).checks['check.one']?.legs,
    ['phone']
  )
  assert.throws(
    () =>
      QaExecutionSchema.parse({
        ...execution,
        checks: { 'check.one': { kind: 'ui', prerequisites: [], legs: ['desktop', 'desktop'] } },
      }),
    /Selected UI legs must be unique/
  )
  assert.throws(
    () =>
      QaExecutionSchema.parse({
        ...execution,
        checks: { 'check.one': { kind: 'backend', prerequisites: [], legs: ['desktop'] } },
      }),
    /Backend checks cannot select viewport legs/
  )
})

await test('the event journal keeps every documented event type', () => {
  const events: unknown[] = [
    { type: 'prerequisite', id: 'worker', outcome: 'ready', evidence: 'The worker answered.' },
    {
      type: 'result',
      checkId: 'check.one',
      leg: 'desktop',
      verdict: 'pass',
      observation: 'The behavior is visible.',
      viewport: { width: 1280, height: 800 },
      evidenceIds: [],
    },
    {
      type: 'review',
      reviewer: 'independent',
      reason: 'Recheck a blocked leg.',
      probes: ['Reopened the workflow.'],
      findings: [{ checkId: 'check.one', leg: 'desktop', verdict: 'blocked', observation: 'Still blocked.' }],
    },
    { type: 'coverage', requirementId: 'requirement.one', decision: { kind: 'gap', reason: 'No observable check.' } },
    {
      type: 'timing',
      phase: 'browser',
      operation: 'click',
      startedAt: '2025-01-02T03:04:05.000Z',
      endedAt: '2025-01-02T03:04:06.000Z',
      durationMs: 1000,
      outcome: 'ok',
    },
    {
      type: 'publication-selection',
      bundleSha256: digest,
      targets: [{ targetId: 'target.one', targetIdentity: 'Selected destination' }],
    },
    { type: 'remove-asset', id: runId },
    { type: 'recommendations', text: 'Keep the run local.' },
    { type: 'export', bundleSha256: digest },
  ]
  const parsedTypes = events.map((event) => QaEventSchema.parse(event).type)
  assert.deepEqual(
    new Set(parsedTypes),
    new Set([
      'prerequisite',
      'result',
      'review',
      'coverage',
      'timing',
      'publication-selection',
      'remove-asset',
      'recommendations',
      'export',
    ])
  )
  assert.throws(() => QaEventSchema.parse({ type: 'unknown-event' }), /type|invalid/i)
})

await test('execution rejects duplicate or unmapped identifiers before a run starts', () => {
  assert.throws(
    () =>
      QaExecutionSchema.parse({
        ...execution,
        requirements: {
          'requirement.one': {
            ...execution.requirements['requirement.one'],
            sourceIds: ['source.diff', 'source.diff'],
          },
        },
      }),
    /repeats a source ID/i
  )
  assert.throws(
    () =>
      QaExecutionSchema.parse({
        ...execution,
        sourceGaps: [
          { sourceId: 'source.diff', reason: 'One' },
          { sourceId: 'source.diff', reason: 'Two' },
        ],
      }),
    /one gap record/i
  )
})
