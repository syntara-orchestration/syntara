import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { CheckSchema, LinkSchema, QaExecutionSchema, SourceRecordSchema } from '../qa-run/contracts.js'
import type { QaEvent, SourceRecord } from '../qa-run/contracts.js'

const SectionSchema = z
  .strictObject({
    title: z.string().trim().min(1),
    checks: z.array(CheckSchema).min(1).max(8),
    coverageFollowUp: z.literal(true).optional(),
  })
  .refine(
    (section) => section.coverageFollowUp === true || section.checks.length >= 4,
    'Plan sections need at least four checks.'
  )
export const QaPlanSchema = z
  .strictObject({
    schemaVersion: z.literal(2),
    pr: z.strictObject({
      number: z.number().int().positive(),
      title: z.string().min(1),
      branch: z.string().min(1),
      headSha: z.string().regex(/^[a-f0-9]{7,64}$/i),
      url: LinkSchema,
    }),
    sources: z.array(SourceRecordSchema).min(1),
    sections: z.array(SectionSchema).min(1),
    execution: QaExecutionSchema.optional(),
  })
  .superRefine((plan, context) => {
    const sourceIds = plan.sources.map((source) => source.id)
    if (new Set(sourceIds).size !== sourceIds.length) {
      context.addIssue({ code: 'custom', message: 'Source IDs must be unique.', path: ['sources'] })
    }
    const allIds = plan.sections.flatMap((section) => section.checks.map((check) => check.id))
    if (new Set(allIds).size !== allIds.length) {
      context.addIssue({ code: 'custom', message: 'Check IDs must be unique across the plan', path: ['sections'] })
    }
    const execution = plan.execution
    if (execution !== undefined) {
      const sources = new Map(plan.sources.map((source) => [source.id, source]))
      for (const [requirementId, requirement] of Object.entries(execution.requirements)) {
        for (const sourceId of requirement.sourceIds) {
          const source = sources.get(sourceId)
          if (source === undefined) {
            context.addIssue({
              code: 'custom',
              message: `Requirement ${requirementId} refers to unknown source ${sourceId}.`,
              path: ['execution', 'requirements', requirementId, 'sourceIds'],
            })
          } else if (!source.requirementIds.includes(requirementId)) {
            context.addIssue({
              code: 'custom',
              message: `Source ${sourceId} must record its contribution to ${requirementId}.`,
              path: ['sources'],
            })
          }
        }
      }
      for (const source of plan.sources) {
        for (const requirementId of source.requirementIds) {
          if (execution.requirements[requirementId]?.sourceIds.includes(source.id) !== true) {
            context.addIssue({
              code: 'custom',
              message: `Source ${source.id} refers to an unknown or unmapped requirement ${requirementId}.`,
              path: ['sources'],
            })
          }
        }
        const hasGap = execution.sourceGaps.some((gap) => gap.sourceId === source.id)
        if ((source.retrievalStatus !== 'complete') !== hasGap) {
          context.addIssue({
            code: 'custom',
            message: `Source ${source.id} retrieval status and gap record must agree.`,
            path: ['execution', 'sourceGaps'],
          })
        }
      }
      for (const gap of execution.sourceGaps) {
        const source = sources.get(gap.sourceId)
        if (source === undefined || source.retrievalStatus === 'complete') {
          context.addIssue({
            code: 'custom',
            message: `Gap refers to an unknown or complete source ${gap.sourceId}.`,
            path: ['execution', 'sourceGaps'],
          })
        }
      }
      const checks = plan.sections.flatMap((section) => section.checks)
      const reject = (message: string) => context.addIssue({ code: 'custom', path: ['execution'], message })
      if (execution.runtime.headSha !== plan.pr.headSha) reject('Runtime evidence must match the exact PR head.')
      if (
        Object.keys(execution.checks).length !== allIds.length ||
        allIds.some((id) => !Object.hasOwn(execution.checks, id))
      ) {
        reject('Execution must describe every stable check ID exactly once.')
      }
      if (Object.keys(execution.requirements).length === 0 && execution.sourceGaps.length === 0) {
        reject('Supply requirements or explain why source coverage is unavailable.')
      }
      for (const check of checks) {
        const required = execution.checks[check.id]?.prerequisites ?? []
        if (required.some((id) => !Object.hasOwn(execution.prerequisites, id)))
          reject(`Unknown prerequisite on ${check.id}.`)
        if (check.state.kind === 'persisted' && !required.includes(check.state.fixture.id)) {
          reject(`Persisted fixture must be a prerequisite on ${check.id}.`)
        }
        for (const id of check.criteriaMapping) {
          if (execution.requirements[id]?.checkIds.includes(check.id) !== true)
            reject(`Criterion ${id} must point back to ${check.id}.`)
        }
      }
      for (const [id, requirement] of Object.entries(execution.requirements)) {
        if (
          requirement.checkIds.some(
            (checkId) => checks.find((check) => check.id === checkId)?.criteriaMapping.includes(id) !== true
          )
        ) {
          reject(`Requirement ${id} refers to a check that does not map back to it.`)
        }
      }
    }
    const validatePlanText = (text: string, path: Array<string | number>) => {
      const codeTag = /<\/?code>/g
      let insideCode = false
      let match: RegExpExecArray | null
      while ((match = codeTag.exec(text)) !== null) {
        if (match[0] === '<code>') {
          if (insideCode) {
            context.addIssue({ code: 'custom', message: 'Inline code markup cannot be nested', path })
          }
          insideCode = true
        } else if (!insideCode) {
          context.addIssue({ code: 'custom', message: 'Inline code markup must be balanced', path })
        } else {
          insideCode = false
        }
      }
      if (insideCode) {
        context.addIssue({ code: 'custom', message: 'Inline code markup must be balanced', path })
      }
      const outsideCode = text.replace(/<code>[\s\S]*?<\/code>/g, '')
      if (/[<>]/.test(outsideCode)) {
        context.addIssue({ code: 'custom', message: 'Only inline <code> markup is supported in plan text', path })
      }
    }
    plan.sections.forEach((section, sectionIndex) => {
      section.checks.forEach((check, checkIndex) => {
        validatePlanText(check.text, ['sections', sectionIndex, 'checks', checkIndex, 'text'])
        check.steps?.forEach((step, stepIndex) => {
          validatePlanText(step, ['sections', sectionIndex, 'checks', checkIndex, 'steps', stepIndex])
        })
        if (check.expected !== undefined) {
          validatePlanText(check.expected, ['sections', sectionIndex, 'checks', checkIndex, 'expected'])
        }
      })
    })
  })

export type QaPlan = z.infer<typeof QaPlanSchema>
export type QaPlanDependencies = {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, contents: string, options: { encoding: 'utf8'; flag: 'wx' }): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
  mkdir(path: string, options: { recursive: true }): Promise<void>
  access(path: string, mode: number): Promise<void>
  runNodeCheck(path: string): { status: number | null; stderr: string }
  makeId(): string
}
const defaultDependencies: QaPlanDependencies = {
  readFile,
  writeFile,
  rename,
  unlink,
  async mkdir(path, options) {
    await mkdir(path, options)
  },
  access,
  runNodeCheck(path) {
    const result = spawnSync(process.execPath, ['--check', path], { encoding: 'utf8' })
    return { status: result.status, stderr: result.stderr }
  },
  makeId: randomUUID,
}
const templatePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../.agents/skills/create-pr-test-plan/template.html'
)
const markerCounts: Record<string, number> = {
  PLAN_TITLE: 3,
  PLAN_BRANCH: 1,
  PLAN_STORAGE_KEY: 1,
  PLAN_DATA: 1,
  PLAN_PR_LINK: 1,
  PLAN_SOURCE_LINKS: 1,
  PLAN_SOURCE_COVERAGE: 1,
  PLAN_REQUIREMENT_COVERAGE: 1,
}
const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
const serializeScriptJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')

export function validateQaPlan(input: unknown): QaPlan {
  return QaPlanSchema.parse(input)
}

export function addCoverageCheck(plan: QaPlan, event: Extract<QaEvent, { type: 'supplement' }>): QaPlan {
  const execution = plan.execution
  if (execution === undefined) throw new Error('Follow-up checks require a structured execution plan.')
  const check = event.check
  const requirements = Object.fromEntries(
    Object.entries(execution.requirements).map(([id, requirement]) => [
      id,
      id === event.requirementId ? { ...requirement, checkIds: [...requirement.checkIds, check.id] } : requirement,
    ])
  )
  const sections = [...plan.sections]
  const last = sections.at(-1)
  if (last?.coverageFollowUp === true && last.checks.length < 8) {
    sections[sections.length - 1] = { ...last, checks: [...last.checks, check] }
  } else {
    sections.push({ title: 'Coverage follow-ups', checks: [check], coverageFollowUp: true })
  }
  return validateQaPlan({
    ...plan,
    sections,
    execution: {
      ...execution,
      requirements,
      checks: {
        ...execution.checks,
        [check.id]: {
          kind: event.kind,
          prerequisites: event.prerequisites,
          ...(event.legs === undefined ? {} : { legs: event.legs }),
        },
      },
    },
  })
}

export function getFixtureBlockers(plan: QaPlan): string[] {
  return plan.sections.flatMap((section) =>
    section.checks.flatMap((check) => {
      if (check.state.kind === 'self-contained' || check.state.fixture.status === 'verified') return []
      return [`${check.state.fixture.id}: ${check.state.fixture.status} (${check.state.fixture.evidence})`]
    })
  )
}

export function renderQaPlan(
  planInput: unknown,
  template: string,
  generationId: string,
  mode: 'plan' | 'run' = 'plan'
): string {
  const plan = validateQaPlan(planInput)
  const sources: SourceRecord[] = plan.sources
  const fixtureBlockers = getFixtureBlockers(plan)
  if (fixtureBlockers.length > 0 && (mode === 'plan' || plan.execution === undefined))
    throw new Error(`Required fixture evidence is not verified: ${fixtureBlockers.join('; ')}`)
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(generationId))
    throw new Error('Generation ID must be 8–80 letters, digits, or hyphens.')
  for (const [marker, expected] of Object.entries(markerCounts)) {
    const actual = template.split(marker).length - 1
    if (actual !== expected) throw new Error(`Template marker ${marker} occurs ${actual} times; expected ${expected}.`)
  }
  const displayPlan = plan.sections.map((section) => ({
    title: escapeHtml(section.title),
    items: section.checks.map((check) => {
      const executionCheck = plan.execution?.checks[check.id]
      const legs =
        executionCheck === undefined
          ? undefined
          : executionCheck.kind === 'backend'
            ? ['backend']
            : (executionCheck.legs ?? ['desktop', 'phone'])
      const legScope = legs === undefined ? {} : { legs }
      if (check.steps !== undefined && check.expected !== undefined) {
        return { text: check.text, steps: check.steps, expected: check.expected, links: check.links, ...legScope }
      }
      return { text: check.text, links: check.links, ...legScope }
    }),
  }))
  const titleText = `PR #${plan.pr.number}: ${plan.pr.title}`
  const titleHtml = escapeHtml(titleText)
  const storageKey = `test-plan-pr-${plan.pr.number}-${generationId}`
  const replacements: Record<string, string[]> = {
    PLAN_TITLE: [titleHtml, titleHtml, serializeScriptJson(titleText)],
    PLAN_BRANCH: [escapeHtml(plan.pr.branch)],
    PLAN_STORAGE_KEY: [storageKey],
    PLAN_DATA: [serializeScriptJson(displayPlan)],
    PLAN_PR_LINK: [serializeScriptJson(plan.pr.url)],
    PLAN_SOURCE_LINKS: [serializeScriptJson(sources.flatMap((source) => source.links))],
    PLAN_SOURCE_COVERAGE: [
      serializeScriptJson(
        sources.map(({ id, kind, identity, retrievalStatus, evidence, requirementIds, gap }) => ({
          id,
          kind,
          identity,
          retrievalStatus,
          evidence,
          requirementIds,
          ...(gap === undefined ? {} : { gap }),
        }))
      ),
    ],
    PLAN_REQUIREMENT_COVERAGE: [
      serializeScriptJson(
        plan.execution === undefined
          ? []
          : Object.entries(plan.execution.requirements).map(([id, requirement]) => ({ id, ...requirement }))
      ),
    ],
  }
  const replacementIndexes = new Map(Object.keys(replacements).map((marker) => [marker, 0]))
  const markerPattern =
    /PLAN_(?:TITLE|BRANCH|STORAGE_KEY|DATA|PR_LINK|SOURCE_LINKS|SOURCE_COVERAGE|REQUIREMENT_COVERAGE)/g
  return template.replace(markerPattern, (marker) => {
    const values = replacements[marker]
    const index = replacementIndexes.get(marker)
    if (values === undefined || index === undefined || values[index] === undefined)
      throw new Error(`Unexpected or repeated template marker ${marker}.`)
    replacementIndexes.set(marker, index + 1)
    return values[index]
  })
}

export async function renderQaPlanFile(
  inputPath: string,
  outputPath: string,
  dependencies: QaPlanDependencies = defaultDependencies
): Promise<{ output: string; generationId: string }> {
  const inputText = await dependencies.readFile(inputPath, 'utf8')
  const plan = validateQaPlan(JSON.parse(inputText))
  const template = await dependencies.readFile(templatePath, 'utf8')
  const generationId = dependencies.makeId()
  const html = renderQaPlan(plan, template, generationId)
  const output = resolve(outputPath)
  const outputDirectory = dirname(output)
  await dependencies.mkdir(outputDirectory, { recursive: true })
  const temporaryOutput = join(outputDirectory, `.${basename(output)}.${generationId}.tmp`)
  const scriptFiles: string[] = []
  try {
    await dependencies.writeFile(temporaryOutput, html, { encoding: 'utf8', flag: 'wx' })
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    if (scripts.length === 0) throw new Error('Rendered HTML contains no script elements.')
    for (let index = 0; index < scripts.length; index += 1) {
      const scriptBody = scripts[index]?.[1]
      if (scriptBody === undefined) throw new Error('Could not extract a rendered script.')
      const scriptPath = join(outputDirectory, `.${basename(output)}.${generationId}.${index}.js`)
      scriptFiles.push(scriptPath)
      await dependencies.writeFile(scriptPath, scriptBody, { encoding: 'utf8', flag: 'wx' })
      const checked = dependencies.runNodeCheck(scriptPath)
      if (checked.status !== 0)
        throw new Error(`Rendered script ${index + 1} failed node --check: ${checked.stderr.trim()}`)
    }
    await dependencies.rename(temporaryOutput, output)
  } finally {
    await Promise.all(
      [temporaryOutput, ...scriptFiles].map(async (path) => {
        try {
          await dependencies.unlink(path)
        } catch {
          /* Temporary cleanup is best effort after validation. */
        }
      })
    )
  }
  await dependencies.access(output, constants.R_OK)
  return { output, generationId }
}
