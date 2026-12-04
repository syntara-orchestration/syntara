import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QaPlan } from '../qa-plan/plan.js'

const extensions = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
])
const verdictOrder = ['pass', 'fail', 'blocked', 'needs-human'] as const
const verdictSet = new Set<string>(verdictOrder)
export type Verdict = (typeof verdictOrder)[number]

type Check = QaPlan['sections'][number]['checks'][number]
export type PlanItem = { readonly section: string; readonly check: Check; readonly key: string }
export type RunStateEntry = { readonly verdict: Verdict; readonly notes: string }
export type RunState = Record<string, RunStateEntry>

export type EvidenceAsset = {
  readonly id?: string | undefined
  readonly checkKey: string
  readonly name: string
  readonly type: string
  readonly bytes: Buffer
}

export type ExportDecision = {
  readonly kind: string
  readonly evidence?: string | undefined
  readonly assertion?: string | undefined
  readonly reason?: string | undefined
}

export type ExportCoverageItem = {
  readonly id: string
  readonly text: string
  readonly basis: string
  readonly sourceIds: readonly string[]
  readonly status: string
  readonly decision?: ExportDecision | undefined
}

export type ExportExecution = {
  readonly results?: Record<string, ReadonlyArray<{ readonly leg?: string; readonly verdict?: string }>> | undefined
  readonly coverage?: readonly ExportCoverageItem[] | undefined
  readonly sourceGaps?: ReadonlyArray<{ readonly sourceId: string; readonly reason: string }> | undefined
}

export type ExportRequest = {
  readonly baseHtml: string
  readonly plan: QaPlan
  readonly state: unknown
  readonly recommendations: string
  readonly assets: readonly EvidenceAsset[]
  readonly runId: string
  readonly execution?: ExportExecution | undefined
}

export type ExportResult = {
  readonly bytes: Buffer
  readonly counts: Record<Verdict, number>
  readonly report: string
}

const escapeScriptJson = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
const safeMarkdown = (value: string): string => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const altText = (value: string): string =>
  safeMarkdown(value)
    .replace(/\s+/g, ' ')
    .replace(/[\\[\]]/g, (match) => `\\${match}`)

const planItems = (plan: QaPlan): PlanItem[] =>
  plan.sections.flatMap((section, si) =>
    section.checks.map((check, ii) => ({ section: section.title, check, key: `${si}-${ii}` }))
  )

function entry(state: RunState, key: string): RunStateEntry {
  const value = state[key]
  if (value === undefined) throw new Error(`Invalid result for ${key}`)
  return value
}

function replaceRequired(source: string, marker: string, replacement: string): string {
  const index = source.indexOf(marker)
  if (index < 0 || source.indexOf(marker, index + marker.length) >= 0) {
    throw new Error(`Plan template marker is missing or repeated: ${marker.slice(0, 28)}`)
  }
  return source.slice(0, index) + replacement + source.slice(index + marker.length)
}

function planMarkdown(value: string): string {
  return value
    .split(/<code>([\s\S]*?)<\/code>/g)
    .map((part, index) => {
      if (index % 2 === 0) return safeMarkdown(part)
      const runs = part.match(/`+/g) ?? []
      const delimiter = '`'.repeat(Math.max(1, ...runs.map((run) => run.length + 1)))
      const padding =
        part.startsWith('`') || part.endsWith('`') || (part.startsWith(' ') && part.endsWith(' ')) ? ' ' : ''
      return delimiter + padding + part + padding + delimiter
    })
    .join('')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseState(value: unknown): RunState {
  if (!isRecord(value)) throw new Error('Run state is invalid')
  const state: RunState = {}
  for (const [key, candidate] of Object.entries(value)) {
    if (
      !isRecord(candidate) ||
      !('verdict' in candidate) ||
      typeof candidate['verdict'] !== 'string' ||
      !verdictSet.has(candidate['verdict']) ||
      !('notes' in candidate) ||
      typeof candidate['notes'] !== 'string'
    ) {
      throw new Error(`Invalid result for ${key}`)
    }
    const verdict = verdictOrder.find((item) => item === candidate['verdict'])
    if (verdict === undefined) throw new Error(`Invalid result for ${key}`)
    state[key] = { verdict, notes: candidate['notes'] }
  }
  return state
}

function validateRun(
  plan: QaPlan,
  rawState: unknown,
  assets: readonly EvidenceAsset[]
): { items: PlanItem[]; state: RunState } {
  const state = parseState(rawState)
  const items = planItems(plan)
  const keys = new Set(items.map((item) => item.key))
  for (const [key] of Object.entries(state)) {
    if (!keys.has(key)) throw new Error(`Invalid result for ${key}`)
  }
  const unrun = items.filter((item) => state[item.key] === undefined)
  if (unrun.length > 0) throw new Error(`Unrun checks: ${unrun.map((item) => item.check.id).join(', ')}`)
  const unexplained = items.filter((item) => {
    const result = entry(state, item.key)
    return result.verdict !== 'pass' && result.notes.trim().length === 0
  })
  if (unexplained.length > 0)
    throw new Error(`Observations required: ${unexplained.map((item) => item.check.id).join(', ')}`)
  for (const asset of assets) {
    if (!keys.has(asset.checkKey) || !extensions.has(asset.type) || !Buffer.isBuffer(asset.bytes))
      throw new Error('Invalid evidence asset')
  }
  return { items, state }
}

type ExportMedia = {
  readonly id?: string | undefined
  readonly checkKey: string
  readonly name: string
  readonly type: string
  readonly path: string
}

function offlineHtml(
  baseHtml: string,
  state: RunState,
  recommendations: string,
  media: readonly ExportMedia[],
  runId: string
): string {
  const dataTag = `<script id="qa-export-data" type="application/json">${escapeScriptJson({ state, recommendations, media, runId })}</script>`
  let html = replaceRequired(baseHtml, '  <script>\n', `${dataTag}\n  <script>\n`)
  html = replaceRequired(
    html,
    'const STORAGE_KEY =',
    "const QA_EXPORT = JSON.parse(document.getElementById('qa-export-data').textContent)\nconst STORAGE_KEY ="
  )
  const storageKeyLine = html.match(/^const STORAGE_KEY = '[^']*'$/m)?.[0]
  if (storageKeyLine === undefined) throw new Error('Plan template storage key is missing')
  html = replaceRequired(html, storageKeyLine, "const STORAGE_KEY = 'qa-export-' + QA_EXPORT.runId")
  html = replaceRequired(
    html,
    "function loadState() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') } catch { return {} } }",
    "function loadState() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') || QA_EXPORT.state } catch { return QA_EXPORT.state } }"
  )
  html = replaceRequired(
    html,
    "let recommendations = localStorage.getItem(RECOMMENDATIONS_KEY) || ''",
    'let recommendations = (() => { try { return localStorage.getItem(RECOMMENDATIONS_KEY) ?? QA_EXPORT.recommendations } catch { return QA_EXPORT.recommendations } })()'
  )
  const evidenceScript = `<style>
    .qa-export-evidence { margin: 8px 0; font: 12px system-ui; }
    .qa-export-evidence strong { display: block; margin-bottom: 4px; }
    .qa-export-evidence a { display: inline-block; margin: 0 8px 6px 0; }
    .qa-export-evidence img, .qa-export-evidence video { display: block; max-width: min(100%, 480px); max-height: 270px; margin: 4px 0 10px; }
  </style><script>
  (() => {
    function drawExportEvidence() {
      document.querySelectorAll('.qa-export-evidence').forEach(node => node.remove())
      const items = [...document.querySelectorAll('#sections .item')]
      let offset = 0
      plan.forEach((section, si) => {
        section.items.forEach((_, ii) => {
          const media = QA_EXPORT.media.filter(asset => asset.checkKey === si + '-' + ii)
          const item = items[offset++]
          if (!item || !media.length) return
          const box = document.createElement('div')
          box.className = 'qa-export-evidence'
          const heading = document.createElement('strong')
          heading.textContent = 'Evidence (' + media.length + ')'
          box.appendChild(heading)
          for (const asset of media) {
            const link = document.createElement('a')
            link.href = asset.path
            link.textContent = asset.name
            link.target = '_blank'
            const preview = document.createElement(asset.type.startsWith('image/') ? 'img' : 'video')
            preview.src = asset.path
            if (preview.tagName === 'IMG') preview.alt = asset.name
            else preview.controls = true
            box.append(link, preview)
          }
          item.querySelector('.item-content')?.appendChild(box)
        })
      })
    }
    const baseRender = render
    render = function () { baseRender(); drawExportEvidence() }
    drawExportEvidence()
  })()
  </script>`
  return replaceRequired(html, '</body>', `${evidenceScript}\n</body>`)
}

function formatLegResults(execution: ExportExecution | undefined): string {
  const legOrder = [
    ['desktop', 'Desktop (1280×800)'],
    ['phone', '390×844 viewport'],
    ['backend', 'Backend'],
  ] as const
  const verdictLabels: Record<Verdict, string> = {
    pass: 'pass',
    fail: 'fail',
    blocked: 'blocked',
    'needs-human': 'need human review',
  }
  const counts = new Map<string, Map<Verdict, number>>(
    legOrder.map(([leg]) => [leg, new Map<Verdict, number>(verdictOrder.map((verdict) => [verdict, 0]))])
  )
  for (const results of Object.values(execution?.results ?? {})) {
    for (const result of results) {
      const leg = result.leg
      const verdict = verdictOrder.find((candidate) => candidate === result.verdict)
      if (leg === undefined || verdict === undefined) continue
      const legCounts = counts.get(leg)
      if (legCounts === undefined) continue
      legCounts.set(verdict, (legCounts.get(verdict) ?? 0) + 1)
    }
  }
  return legOrder
    .map(([leg, label]) => {
      const legCounts = counts.get(leg)
      if (legCounts === undefined) return ''
      const outcomes = [...legCounts]
        .filter(([, count]) => count > 0)
        .map(([verdict, count]) => `${count} ${verdictLabels[verdict]}`)
      return outcomes.length > 0 ? `${label}: ${outcomes.join(', ')}` : ''
    })
    .filter((line) => line.length > 0)
    .join('; ')
}

function reportMarkdown(
  plan: QaPlan,
  items: readonly PlanItem[],
  state: RunState,
  recommendations: string,
  media: readonly ExportMedia[],
  legResultSummary: string
): { text: string; counts: Record<Verdict, number> } {
  const counts: Record<Verdict, number> = { pass: 0, fail: 0, blocked: 0, 'needs-human': 0 }
  for (const item of items) counts[entry(state, item.key).verdict] += 1
  const lines = [
    `# QA run: ${safeMarkdown(plan.pr.title)}`,
    '',
    `PR: ${plan.pr.url.url}`,
    `Head: ${plan.pr.headSha}`,
    '',
    `Pass: ${counts.pass} | Fail: ${counts.fail} | Blocked: ${counts.blocked} | Needs human: ${counts['needs-human']}`,
    '',
  ]
  if (legResultSummary.length > 0) lines.splice(lines.length - 1, 0, `Leg results — ${legResultSummary}`)
  let section = ''
  for (const item of items) {
    if (item.section !== section) {
      section = item.section
      lines.push(`## ${safeMarkdown(section)}`, '')
    }
    const result = entry(state, item.key)
    lines.push(`### ${item.check.id} — ${planMarkdown(item.check.text)} — ${result.verdict.toUpperCase()}`, '')
    lines.push(`Criteria: ${item.check.criteriaMapping.map(safeMarkdown).join('; ')}`)
    if (item.check.links.length > 0)
      lines.push(
        `Starting links: ${item.check.links.map((link) => `[${altText(link.label)}](${link.url})`).join(' · ')}`
      )
    lines.push('')
    item.check.steps?.forEach((step, index) => lines.push(`${index + 1}. ${planMarkdown(step)}`))
    if (item.check.expected !== undefined) lines.push('', `Expected: ${planMarkdown(item.check.expected)}`)
    if (result.notes.trim().length > 0) lines.push('', `Observed: ${safeMarkdown(result.notes.trim())}`)
    for (const asset of media.filter((candidate) => candidate.checkKey === item.key)) {
      lines.push(
        '',
        asset.type.startsWith('image/') ? `![${altText(asset.name)}](${asset.path})` : `![](${asset.path})`
      )
    }
    lines.push('')
  }
  if (recommendations.trim().length > 0)
    lines.push('## Overall recommendations', '', safeMarkdown(recommendations.trim()), '')
  return { text: lines.join('\n'), counts }
}

function codeBlock(content: string): string {
  const longestRun = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${fence}md\n${content}\n${fence}`
}

function failureHandoff(
  plan: QaPlan,
  item: PlanItem,
  items: readonly PlanItem[],
  state: RunState,
  media: readonly ExportMedia[],
  runId: string
): string {
  const result = entry(state, item.key)
  const itemIndex = items.indexOf(item)
  const related = items
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.section === item.section && entry(state, candidate.key).verdict === 'pass')
    .sort((a, b) => Math.abs(a.index - itemIndex) - Math.abs(b.index - itemIndex))[0]?.candidate
  const steps =
    item.check.steps !== undefined && item.check.steps.length > 0
      ? item.check.steps.map((step, index) => `${index + 1}. ${planMarkdown(step)}`)
      : ['1. Reproduce the failed scenario described in the plan.']
  const criteria =
    item.check.criteriaMapping.length > 0
      ? item.check.criteriaMapping.map(planMarkdown).join('; ')
      : 'No acceptance criterion is mapped; confirm scope before changing code.'
  const expected =
    item.check.expected !== undefined
      ? planMarkdown(item.check.expected)
      : 'Confirm the expected behavior before changing code.'
  const evidence = media.filter((asset) => asset.checkKey === item.key).map((asset) => asset.name)
  const relatedTest =
    related !== undefined
      ? `2. Preserve the nearby passing behavior: ${planMarkdown(related.check.text)}${related.check.expected !== undefined ? `. Assert: ${planMarkdown(related.check.expected)}` : ''}.`
      : '2. Identify the closest existing behavior this fix could affect and add a test that preserves its current result.'
  const content = [
    'Task: Triage this QA failure; implement a fix only if the expected behavior is in scope.',
    `PR: ${plan.pr.url.url}`,
    `QA run: ${runId}`,
    `Tested head: ${plan.pr.headSha}`,
    `Failed check: ${item.check.id} — ${planMarkdown(item.check.text)}`,
    '',
    'Reproduction:',
    ...steps,
    '',
    `Acceptance criteria: ${criteria}`,
    `Expected: ${expected}`,
    `Observed: ${planMarkdown(result.notes.trim())}`,
    `Evidence files attached to this QA report: ${evidence.length > 0 ? evidence.join(', ') : 'none recorded'}`,
    '',
    'Scope gate: Confirm the expected behavior is required. If it is out of scope, report the mismatch and make no product-code changes.',
    '',
    'Suggested regression tests (confirm or refine):',
    `1. Repeat the failed steps and assert the expected result: ${expected}`,
    relatedTest,
    '',
    'If in scope, implement the smallest fix and preserve the related passing behavior.',
    'Return: scope decision, files changed, regression tests added, and test results.',
  ].join('\n')
  return [
    '<details>',
    `<summary>Agent handoff (copy): ${safeMarkdown(item.check.text)}</summary>`,
    '',
    codeBlock(content),
    '',
    '</details>',
  ].join('\n')
}

function prCommentMarkdown(
  plan: QaPlan,
  items: readonly PlanItem[],
  state: RunState,
  report: string,
  counts: Record<Verdict, number>,
  runId: string,
  media: readonly ExportMedia[],
  coverageSummary: string,
  legResultSummary: string
): string {
  const passed = counts.pass > 0 ? `✅ ${counts.pass} passed` : `${counts.pass} passed`
  const failed = counts.fail > 0 ? `❌ ${counts.fail} failed` : `${counts.fail} failed`
  const attention = items
    .filter((item) => {
      const verdict = entry(state, item.key).verdict
      return verdict === 'fail' || verdict === 'blocked'
    })
    .map((item) => {
      const result = entry(state, item.key)
      const observation = result.notes.trim().replace(/\s+/g, ' ')
      return `${result.verdict.toUpperCase()}: ${planMarkdown(item.check.text)}. Observed: ${planMarkdown(observation)}`
    })
  const handoffs = items
    .filter((item) => entry(state, item.key).verdict === 'fail')
    .map((item) => failureHandoff(plan, item, items, state, media, runId))
  return [
    `AI-Assisted: Agentic QA Run ${runId} for [PR #${plan.pr.number}](${plan.pr.url.url}) at \`${plan.pr.headSha}\`.`,
    '',
    `**Results:** ${passed} · ${failed} · ${counts.blocked} blocked · ${counts['needs-human']} need human review.`,
    ...(coverageSummary.length > 0 ? ['', coverageSummary] : []),
    ...(legResultSummary.length > 0 ? ['', `**Leg results:** ${legResultSummary}.`] : []),
    ...(attention.length > 0 ? ['', '**Attention:**', '', ...attention.map((finding) => `- ${finding}`)] : []),
    ...handoffs.flatMap((handoff) => ['', handoff]),
    '',
    '<details>',
    `<summary>Full plan and results (${items.length} checks)</summary>`,
    '',
    report,
    '',
    '</details>',
    '',
  ].join('\n')
}

export async function exportRun(request: ExportRequest): Promise<ExportResult> {
  const { baseHtml, plan, recommendations, assets, runId, execution } = request
  const { items, state } = validateRun(plan, request.state, assets)
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(runId)) throw new Error('Run ID is invalid')
  const media: ExportMedia[] = assets.map((asset, index) => {
    const extension = extensions.get(asset.type)
    if (extension === undefined) throw new Error('Invalid evidence asset')
    return {
      ...(asset.id !== undefined ? { id: asset.id } : {}),
      checkKey: asset.checkKey,
      name: asset.name,
      type: asset.type,
      path: `evidence/${String(index + 1).padStart(4, '0')}-${asset.checkKey}.${extension}`,
    }
  })
  const legResultSummary = formatLegResults(execution)
  const { text, counts } = reportMarkdown(plan, items, state, recommendations, media, legResultSummary)
  const coverage = execution?.coverage ?? []
  const sourceGaps = execution?.sourceGaps ?? []
  const incomplete = coverage.filter((item) => item.status !== 'pass')
  const sources = plan.sources
  const report =
    text +
    [
      '',
      '## Source retrieval',
      '',
      ...sources.map((source) => {
        const contribution =
          source.requirementIds.length > 0 ? source.requirementIds.join(', ') : 'no requirements identified'
        const evidence = source.evidence.length > 0 ? ` — ${safeMarkdown(source.evidence)}` : ''
        const gap = source.gap !== undefined ? ` — gap: ${safeMarkdown(source.gap)}` : ''
        return `- ${safeMarkdown(source.kind)}: ${safeMarkdown(source.identity)} — ${source.retrievalStatus.toUpperCase()} — contributes to ${contribution}${evidence}${gap}`
      }),
      '',
      '## Requirement coverage',
      '',
      ...coverage.map((item) => {
        const decision = item.decision
        const detail =
          decision?.kind === 'checks'
            ? decision.evidence
            : decision?.kind === 'ci'
              ? decision.assertion
              : decision?.reason
        const basis = item.basis === 'formal' ? 'FORMAL' : 'INFERRED FROM DIFF'
        return `- ${item.id} — ${item.status.toUpperCase()} — ${basis} — ${safeMarkdown(item.text)} (sources: ${item.sourceIds.join(', ')})${detail !== undefined ? ` — ${safeMarkdown(detail)}` : ''}`
      }),
      ...sourceGaps.map((gap) => `- Source gap (${safeMarkdown(gap.sourceId)}) — ${safeMarkdown(gap.reason)}`),
      '',
    ].join('\n')
  const incompleteSources = sources.filter((source) => source.retrievalStatus !== 'complete')
  const coverageSummary =
    `Requirement coverage: ${coverage.length - incomplete.length}/${coverage.length} passed · ${sourceGaps.length} source gaps across ${incompleteSources.length} incomplete sources.` +
    (incomplete.length > 0 ? ` Open: ${incomplete.map((item) => `${item.id} (${item.status})`).join(', ')}.` : '')
  const prComment = prCommentMarkdown(
    plan,
    items,
    state,
    report,
    counts,
    runId,
    media,
    coverageSummary,
    legResultSummary
  )
  const html = offlineHtml(baseHtml, state, recommendations, media, runId)
  const scratch = await mkdtemp(join(tmpdir(), 'qa-run-export-'))
  try {
    await mkdir(join(scratch, 'evidence'))
    await Promise.all(
      assets.map(async (asset, index) => writeFile(join(scratch, media[index]?.path ?? ''), asset.bytes))
    )
    await writeFile(join(scratch, 'index.html'), html)
    await writeFile(join(scratch, 'report.md'), report)
    await writeFile(join(scratch, 'pr-comment.md'), prComment)
    await writeFile(
      join(scratch, 'manifest.json'),
      JSON.stringify(
        {
          runId,
          plan,
          counts,
          results: state,
          checks: items.map((item) => ({
            key: item.key,
            id: item.check.id,
            criteriaMapping: item.check.criteriaMapping,
            links: item.check.links,
            verdict: entry(state, item.key).verdict,
            notes: entry(state, item.key).notes,
            evidence: media.filter((asset) => asset.checkKey === item.key),
          })),
          media,
          ...(execution !== undefined ? { execution: { schemaVersion: 1, ...execution } } : {}),
        },
        null,
        2
      )
    )
    const archive = join(scratch, 'bundle.zip')
    const zipped = spawnSync(
      'zip',
      ['-q', '-r', archive, 'index.html', 'report.md', 'pr-comment.md', 'manifest.json', 'evidence'],
      { cwd: scratch, encoding: 'utf8' }
    )
    if (zipped.error !== undefined) {
      if ('code' in zipped.error && zipped.error.code === 'ENOENT')
        throw new Error(
          'The QA run is saved. Install zip and add it to PATH, then restart the QA server with --resume and retry /export.',
          { cause: zipped.error }
        )
      throw new Error(`Could not launch zip: ${zipped.error.message}`, { cause: zipped.error })
    }
    if (zipped.status !== 0) {
      const stderr = zipped.stderr.trim()
      throw new Error(
        `ZIP export failed: ${stderr === '' ? (zipped.signal ?? `exit status ${String(zipped.status)}`) : stderr}`
      )
    }
    return { bytes: await readFile(archive), counts, report }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
