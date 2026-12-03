import { z } from 'zod'

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
const explanation = z.string().trim().min(1).max(4000)
const timestamp = z.iso.datetime()
const httpUrl = z.url({ protocol: /^https?$/ })
const headSha = z.string().regex(/^[a-f0-9]{40}$/i)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const verdict = z.enum(['pass', 'fail', 'blocked', 'needs-human'])
const nonPass = verdict.exclude(['pass'])
const leg = z.enum(['desktop', 'phone', 'backend'])
const uiLeg = z.enum(['desktop', 'phone'])
const dimensions = z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() })

const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const protocol = new URL(value).protocol
    return protocol === 'http:' || protocol === 'https:'
  }, 'URL must use HTTP or HTTPS')
export const LinkSchema = z.strictObject({ label: z.string().trim().min(1), url: HttpUrlSchema })
export const SourceRecordSchema = z
  .strictObject({
    id,
    kind: z.string().trim().min(1).max(120),
    identity: explanation,
    retrievalStatus: z.enum(['complete', 'partial', 'blocked', 'unavailable', 'unknown']),
    evidence: explanation,
    requirementIds: z.array(id),
    links: z.array(LinkSchema),
    gap: explanation.optional(),
  })
  .superRefine((source, context) => {
    if (new Set(source.requirementIds).size !== source.requirementIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'A source cannot repeat a requirement ID.',
        path: ['requirementIds'],
      })
    }
    if (source.retrievalStatus === 'complete' && source.gap !== undefined) {
      context.addIssue({ code: 'custom', message: 'Complete sources cannot have a retrieval gap.', path: ['gap'] })
    }
    if (source.retrievalStatus !== 'complete' && source.gap === undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Partial and unavailable sources need an explicit gap.',
        path: ['gap'],
      })
    }
  })
const FixtureSchema = z.strictObject({
  id: z.string().min(1),
  status: z.enum(['verified', 'missing', 'blocked']),
  evidence: z.string().trim().min(1),
})
export const CheckSchema = z
  .strictObject({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/),
    text: z.string().trim().min(1),
    steps: z.array(z.string().trim().min(1)).min(1).optional(),
    expected: z.string().trim().min(1).optional(),
    links: z.array(LinkSchema),
    criteriaMapping: z.array(z.string().min(1)).min(1),
    state: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('self-contained'), evidence: z.string().trim().min(1) }),
      z.strictObject({ kind: z.literal('persisted'), fixture: FixtureSchema }),
    ]),
  })
  .superRefine((check, context) => {
    const hasSteps = check.steps !== undefined
    const hasExpected = check.expected !== undefined
    if (hasSteps !== hasExpected) {
      context.addIssue({
        code: 'custom',
        message: 'Structured checks require both steps and expected.',
        path: [hasSteps ? 'expected' : 'steps'],
      })
    }
    if (hasSteps && check.text.length > 140) {
      context.addIssue({
        code: 'custom',
        message: 'Use a short check title; put the action path in steps and the pass condition in expected.',
        path: ['text'],
      })
    }
  })
export const QaExecutionSchema = z
  .strictObject({
    schemaVersion: z.literal(2),
    runtime: z.strictObject({ headSha, identity: explanation, evidence: explanation }),
    checks: z.record(
      id,
      z
        .strictObject({
          kind: z.enum(['ui', 'backend']),
          prerequisites: z.array(id),
          legs: z.array(uiLeg).min(1).optional(),
        })
        .superRefine((check, context) => {
          if (check.legs !== undefined && new Set(check.legs).size !== check.legs.length) {
            context.addIssue({ code: 'custom', message: 'Selected UI legs must be unique.', path: ['legs'] })
          }
          if (check.kind === 'backend' && check.legs !== undefined) {
            context.addIssue({ code: 'custom', message: 'Backend checks cannot select viewport legs.', path: ['legs'] })
          }
        })
    ),
    prerequisites: z.record(id, z.strictObject({ probe: explanation })),
    requirements: z.record(
      id,
      z.strictObject({
        text: explanation,
        basis: z.enum(['formal', 'inferred-from-diff']),
        sourceIds: z.array(id).min(1),
        checkIds: z.array(id),
      })
    ),
    sourceGaps: z.array(z.strictObject({ sourceId: id, reason: explanation })),
  })
  .superRefine((execution, context) => {
    for (const [requirementId, requirement] of Object.entries(execution.requirements)) {
      if (new Set(requirement.sourceIds).size !== requirement.sourceIds.length) {
        context.addIssue({
          code: 'custom',
          message: `Requirement ${requirementId} repeats a source ID.`,
          path: ['requirements', requirementId, 'sourceIds'],
        })
      }
    }
    const gapIds = execution.sourceGaps.map((gap) => gap.sourceId)
    if (new Set(gapIds).size !== gapIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Each partial or unavailable source must have one gap record.',
        path: ['sourceGaps'],
      })
    }
  })

const prerequisite = z.strictObject({
  type: z.literal('prerequisite'),
  id,
  outcome: z.enum(['ready', 'blocked', 'unknown']),
  evidence: explanation,
})
const QaResultSchema = z.strictObject({
  type: z.literal('result'),
  checkId: id,
  leg,
  verdict,
  observation: explanation,
  viewport: dimensions.nullable(),
  evidenceIds: z.array(z.uuid()),
})
const review = z.strictObject({
  type: z.literal('review'),
  reviewer: z.enum(['independent', 'execution-agent']),
  reason: explanation,
  probes: z.array(explanation).min(1),
  findings: z.array(z.strictObject({ checkId: id, leg, verdict: nonPass, observation: explanation })).min(1),
})
const coverage = z.strictObject({
  type: z.literal('coverage'),
  requirementId: id,
  decision: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('checks'), checkIds: z.array(id).min(1), evidence: explanation }),
    z.strictObject({ kind: z.literal('ci'), headSha, jobUrl: httpUrl, assertion: explanation }),
    z.strictObject({ kind: z.literal('gap'), reason: explanation }),
  ]),
})
const supplement = z.strictObject({
  type: z.literal('supplement'),
  requirementId: id,
  check: CheckSchema,
  kind: z.enum(['ui', 'backend']),
  legs: z.array(uiLeg).min(1).optional(),
  prerequisites: z.array(id),
})
const timing = z
  .strictObject({
    type: z.literal('timing'),
    phase: z.enum([
      'context',
      'environment',
      'fixtures',
      'login',
      'browser',
      'evidence',
      'review',
      'approval',
      'export',
      'publication',
    ]),
    operation: id,
    startedAt: timestamp,
    endedAt: timestamp,
    durationMs: z.number().finite().nonnegative(),
    outcome: z.enum(['ok', 'error', 'timeout', 'retry']),
    checkId: id.optional(),
    leg: leg.optional(),
  })
  .refine((value) => Date.parse(value.startedAt) <= Date.parse(value.endedAt), 'Timing ends before it starts')
const publication = z.strictObject({
  type: z.literal('publication'),
  targetId: id,
  targetIdentity: explanation,
  bundleSha256: digest,
  result: z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('verified'), remoteId: explanation, evidence: explanation }),
    z.strictObject({ outcome: z.enum(['blocked', 'unknown']), evidence: explanation }),
  ]),
})
const publicationSelection = z
  .strictObject({
    type: z.literal('publication-selection'),
    bundleSha256: digest,
    targets: z
      .array(z.strictObject({ targetId: id, targetIdentity: explanation }))
      .min(1)
      .max(20),
  })
  .superRefine((selection, context) => {
    const targetIds = selection.targets.map((target) => target.targetId)
    if (new Set(targetIds).size !== targetIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Selected publication target IDs must be unique.',
        path: ['targets'],
      })
    }
  })
const media = z.strictObject({
  type: z.literal('asset'),
  id: z.uuid(),
  checkId: id,
  leg: leg.nullable(),
  name: z.string().trim().min(1).max(120),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm']),
  sha256: digest,
})
export const QaEventSchema = z.discriminatedUnion('type', [
  prerequisite,
  QaResultSchema,
  review,
  coverage,
  supplement,
  timing,
  publication,
  publicationSelection,
  media,
  z.strictObject({ type: z.literal('remove-asset'), id: z.uuid() }),
  z.strictObject({ type: z.literal('recommendations'), text: z.string().max(2000) }),
  z.strictObject({ type: z.literal('export'), bundleSha256: digest }),
])
export const QaJournalEntrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  recordedAt: timestamp,
  event: QaEventSchema,
})
export const QaRunIdentitySchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  prUrl: httpUrl,
  headSha,
  planSha256: digest,
  appUrl: httpUrl,
  runtimeIdentity: explanation,
  createdAt: timestamp,
})
export type QaExecution = z.infer<typeof QaExecutionSchema>
export type SourceRecord = z.infer<typeof SourceRecordSchema>
export type QaEvent = z.infer<typeof QaEventSchema>
export type QaResult = z.infer<typeof QaResultSchema>
export type QaRunIdentity = z.infer<typeof QaRunIdentitySchema>
export type Leg = z.infer<typeof leg>

export const QaTimingSummarySchema = z.strictObject({
  schemaVersion: z.literal(1),
  runId: z.uuid(),
  elapsedMs: z.number().nonnegative(),
  humanApprovalMs: z.number().nonnegative(),
  measuredActiveMs: z.number().nonnegative(),
  overlappingPhaseMs: z.number().nonnegative(),
  timeoutMs: z.number().nonnegative(),
  retryMs: z.number().nonnegative(),
  completedCheckLegs: z.number().int().nonnegative(),
  phases: z.record(
    z.string(),
    z.strictObject({ calls: z.number().int().positive(), durationMs: z.number().nonnegative() })
  ),
})
