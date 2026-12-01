import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const extensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'],
  ['video/mp4', 'mp4'], ['video/webm', 'webm']
])
const verdicts = new Set(['pass', 'fail', 'blocked', 'needs-human'])
const escapeScriptJson = value => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
const safeMarkdown = value => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const altText = value => safeMarkdown(value).replace(/\s+/g, ' ').replace(/[\\[\]]/g, match => `\\${match}`)
const planItems = plan => plan.sections.flatMap((section, si) => section.checks.map((check, ii) => ({ section: section.title, check, key: `${si}-${ii}` })))

function replaceRequired(source, marker, replacement) {
  const index = source.indexOf(marker)
  if (index < 0 || source.indexOf(marker, index + marker.length) >= 0) throw new Error(`Plan template marker is missing or repeated: ${marker.slice(0, 28)}`)
  return source.slice(0, index) + replacement + source.slice(index + marker.length)
}

function planMarkdown(value) {
  return value.split(/<code>([\s\S]*?)<\/code>/g).map((part, index) => {
    if (index % 2 === 0) return safeMarkdown(part)
    const runs = part.match(/`+/g) || []
    const delimiter = '`'.repeat(Math.max(1, ...runs.map(run => run.length + 1)))
    const padding = part.startsWith('`') || part.endsWith('`') || (part.startsWith(' ') && part.endsWith(' ')) ? ' ' : ''
    return delimiter + padding + part + padding + delimiter
  }).join('')
}

function validateRun(plan, state, assets) {
  const items = planItems(plan)
  const keys = new Set(items.map(item => item.key))
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Run state is invalid')
  for (const [key, entry] of Object.entries(state)) {
    if (!keys.has(key) || !entry || typeof entry !== 'object' || !verdicts.has(entry.verdict) || typeof entry.notes !== 'string') {
      throw new Error(`Invalid result for ${key}`)
    }
  }
  const unrun = items.filter(item => !verdicts.has(state[item.key]?.verdict))
  if (unrun.length) throw new Error(`Unrun checks: ${unrun.map(item => item.check.id).join(', ')}`)
  const unexplained = items.filter(item => state[item.key].verdict !== 'pass' && !state[item.key].notes.trim())
  if (unexplained.length) throw new Error(`Observations required: ${unexplained.map(item => item.check.id).join(', ')}`)
  for (const asset of assets) {
    if (!keys.has(asset.checkKey) || !extensions.has(asset.type) || !Buffer.isBuffer(asset.bytes)) throw new Error('Invalid evidence asset')
  }
  return items
}

function offlineHtml(baseHtml, state, recommendations, media, runId) {
  const dataTag = `<script id="qa-export-data" type="application/json">${escapeScriptJson({ state, recommendations, media, runId })}</script>`
  let html = replaceRequired(baseHtml, '  <script>\n', `${dataTag}\n  <script>\n`)
  html = replaceRequired(html, 'const STORAGE_KEY =', "const QA_EXPORT = JSON.parse(document.getElementById('qa-export-data').textContent)\nconst STORAGE_KEY =")
  const storageKeyLine = html.match(/^const STORAGE_KEY = '[^']*'$/m)?.[0]
  if (!storageKeyLine) throw new Error('Plan template storage key is missing')
  html = replaceRequired(html, storageKeyLine, "const STORAGE_KEY = 'qa-export-' + QA_EXPORT.runId")
  html = replaceRequired(html,
    "function loadState() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') } catch { return {} } }",
    "function loadState() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') || QA_EXPORT.state } catch { return QA_EXPORT.state } }"
  )
  html = replaceRequired(html,
    "let recommendations = localStorage.getItem(RECOMMENDATIONS_KEY) || ''",
    "let recommendations = (() => { try { return localStorage.getItem(RECOMMENDATIONS_KEY) ?? QA_EXPORT.recommendations } catch { return QA_EXPORT.recommendations } })()"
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

function formatLegResults(execution) {
  const legOrder = [
    ['desktop', 'Desktop (1280×800)'],
    ['phone', '390×844 viewport'],
    ['backend', 'Backend']
  ]
  const verdictLabels = { pass: 'pass', fail: 'fail', blocked: 'blocked', 'needs-human': 'need human review' }
  const verdicts = Object.keys(verdictLabels)
  const counts = new Map(legOrder.map(([leg]) => [leg, new Map(verdicts.map(verdict => [verdict, 0]))]))
  for (const results of Object.values(execution?.results ?? {})) {
    if (!Array.isArray(results)) continue
    for (const result of results) {
      const legCounts = counts.get(result?.leg)
      if (!legCounts || !legCounts.has(result?.verdict)) continue
      legCounts.set(result.verdict, legCounts.get(result.verdict) + 1)
    }
  }
  return legOrder.map(([leg, label]) => {
    const outcomes = [...counts.get(leg)]
      .filter(([, count]) => count > 0)
      .map(([verdict, count]) => count + ' ' + verdictLabels[verdict])
    return outcomes.length ? label + ': ' + outcomes.join(', ') : ''
  }).filter(Boolean).join('; ')
}

function reportMarkdown(plan, items, state, recommendations, media, legResultSummary) {
  const counts = { pass: 0, fail: 0, blocked: 0, 'needs-human': 0 }
  for (const item of items) counts[state[item.key].verdict] += 1
  const lines = [
    `# QA run: ${safeMarkdown(plan.pr.title)}`, '',
    `PR: ${plan.pr.url.url}`, `Head: ${plan.pr.headSha}`, '',
    `Pass: ${counts.pass} | Fail: ${counts.fail} | Blocked: ${counts.blocked} | Needs human: ${counts['needs-human']}`, ''
  ]
  if (legResultSummary) lines.splice(lines.length - 1, 0, 'Leg results — ' + legResultSummary)
  let section = ''
  for (const item of items) {
    if (item.section !== section) { section = item.section; lines.push(`## ${safeMarkdown(section)}`, '') }
    const result = state[item.key]
    lines.push(`### ${item.check.id} — ${planMarkdown(item.check.text)} — ${result.verdict.toUpperCase()}`, '')
    lines.push(`Criteria: ${item.check.criteriaMapping.map(safeMarkdown).join('; ')}`)
    if (item.check.links.length) lines.push(`Starting links: ${item.check.links.map(link => `[${altText(link.label)}](${link.url})`).join(' · ')}`)
    lines.push('')
    item.check.steps?.forEach((step, index) => lines.push(`${index + 1}. ${planMarkdown(step)}`))
    if (item.check.expected) lines.push('', `Expected: ${planMarkdown(item.check.expected)}`)
    if (result.notes.trim()) lines.push('', `Observed: ${safeMarkdown(result.notes.trim())}`)
    const evidence = media.filter(asset => asset.checkKey === item.key)
    for (const asset of evidence) lines.push('', asset.type.startsWith('image/') ? `![${altText(asset.name)}](${asset.path})` : `![](${asset.path})`)
    lines.push('')
  }
  if (recommendations.trim()) lines.push('## Overall recommendations', '', safeMarkdown(recommendations.trim()), '')
  return { text: lines.join('\n'), counts }
}

function codeBlock(content) {
  const longestRun = Math.max(0, ...(content.match(/`+/g) || []).map(run => run.length))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${fence}md\n${content}\n${fence}`
}

function failureHandoff(plan, item, items, state, media, runId) {
  const result = state[item.key]
  const itemIndex = items.indexOf(item)
  const related = items
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.section === item.section && state[candidate.key].verdict === 'pass')
    .sort((a, b) => Math.abs(a.index - itemIndex) - Math.abs(b.index - itemIndex))[0]?.candidate
  const steps = item.check.steps?.length
    ? item.check.steps.map((step, index) => `${index + 1}. ${planMarkdown(step)}`)
    : ['1. Reproduce the failed scenario described in the plan.']
  const criteria = item.check.criteriaMapping?.length
    ? item.check.criteriaMapping.map(planMarkdown).join('; ')
    : 'No acceptance criterion is mapped; confirm scope before changing code.'
  const expected = item.check.expected ? planMarkdown(item.check.expected) : 'Confirm the expected behavior before changing code.'
  const evidence = media.filter(asset => asset.checkKey === item.key).map(asset => asset.name)
  const relatedTest = related
    ? `2. Preserve the nearby passing behavior: ${planMarkdown(related.check.text)}${related.check.expected ? `. Assert: ${planMarkdown(related.check.expected)}` : ''}.`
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
    `Evidence files attached to this QA report: ${evidence.length ? evidence.join(', ') : 'none recorded'}`,
    '',
    'Scope gate: Confirm the expected behavior is required. If it is out of scope, report the mismatch and make no product-code changes.',
    '',
    'Suggested regression tests (confirm or refine):',
    `1. Repeat the failed steps and assert the expected result: ${expected}`,
    relatedTest,
    '',
    'If in scope, implement the smallest fix and preserve the related passing behavior.',
    'Return: scope decision, files changed, regression tests added, and test results.'
  ].join('\n')
  return [
    '<details>',
    `<summary>Agent handoff (copy): ${safeMarkdown(item.check.text)}</summary>`,
    '',
    codeBlock(content),
    '',
    '</details>'
  ].join('\n')
}

function prCommentMarkdown(plan, items, state, report, counts, runId, media, coverageSummary, legResultSummary) {
  const passed = counts.pass > 0 ? `✅ ${counts.pass} passed` : `${counts.pass} passed`
  const failed = counts.fail > 0 ? `❌ ${counts.fail} failed` : `${counts.fail} failed`
  const attention = items.filter(item => ['fail', 'blocked'].includes(state[item.key].verdict)).map(item => {
    const result = state[item.key]
    return `${result.verdict.toUpperCase()}: ${planMarkdown(item.check.text)}. Observed: ${planMarkdown(result.notes.trim())}`
  })
  const handoffs = items
    .filter(item => state[item.key].verdict === 'fail')
    .map(item => failureHandoff(plan, item, items, state, media, runId))
  const body = [
    `AI-Assisted: Agentic QA Run ${runId} for [PR #${plan.pr.number}](${plan.pr.url.url}) at \`${plan.pr.headSha}\`.`,
    '',
    `**Results:** ${passed} · ${failed} · ${counts.blocked} blocked · ${counts['needs-human']} need human review.`,
    ...(coverageSummary ? ['', coverageSummary] : []),
    ...(legResultSummary ? ['', '**Leg results:** ' + legResultSummary + '.'] : []),
    ...(attention.length ? ['', `**Attention:** ${attention.join(', ')}`] : []),
    ...handoffs.flatMap(handoff => ['', handoff]),
    '',
    '<details>',
    `<summary>Full plan and results (${items.length} checks)</summary>`,
    '',
    report,
    '',
    '</details>',
    ''
  ].join('\n')
  return body
}

export async function exportRun({ baseHtml, plan, state, recommendations, assets, runId, execution }) {
  const items = validateRun(plan, state, assets)
  if (typeof recommendations !== 'string') throw new Error('Recommendations are invalid')
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{4,64}$/.test(runId)) throw new Error('Run ID is invalid')
  const media = assets.map((asset, index) => ({
    ...(asset.id ? { id: asset.id } : {}),
    checkKey: asset.checkKey,
    name: asset.name,
    type: asset.type,
    path: `evidence/${String(index + 1).padStart(4, '0')}-${asset.checkKey}.${extensions.get(asset.type)}`
  }))
  const legResultSummary = formatLegResults(execution)
  const { text, counts } = reportMarkdown(plan, items, state, recommendations, media, legResultSummary)
  const coverage = execution?.coverage ?? []
  const sourceGaps = execution?.sourceGaps ?? []
  const incomplete = coverage.filter(item => item.status !== 'pass')
  const sources = plan.sources ?? []
  const report = execution ? text + [
    '', '## Source retrieval', '',
    ...sources.map(source => {
      const contribution = source.requirementIds.length ? source.requirementIds.join(', ') : 'no requirements identified'
      const evidence = source.evidence ? ` — ${safeMarkdown(source.evidence)}` : ''
      const gap = source.gap ? ` — gap: ${safeMarkdown(source.gap)}` : ''
      return `- ${safeMarkdown(source.kind)}: ${safeMarkdown(source.identity)} — ${source.retrievalStatus.toUpperCase()} — contributes to ${contribution}${evidence}${gap}`
    }),
    '', '## Requirement coverage', '',
    ...coverage.map(item => {
      const decision = item.decision
      const detail = decision?.kind === 'checks' ? decision.evidence : decision?.kind === 'ci' ? decision.assertion : decision?.reason
      const basis = item.basis === 'formal' ? 'FORMAL' : 'INFERRED FROM DIFF'
      return `- ${item.id} — ${item.status.toUpperCase()} — ${basis} — ${safeMarkdown(item.text)} (sources: ${item.sourceIds.join(', ')})${detail ? ` — ${safeMarkdown(detail)}` : ''}`
    }),
    ...sourceGaps.map(gap => `- Source gap (${safeMarkdown(gap.sourceId)}) — ${safeMarkdown(gap.reason)}`), ''
  ].join('\n') : text
  const incompleteSources = sources.filter(source => source.retrievalStatus !== 'complete')
  const coverageSummary = execution
    ? `Requirement coverage: ${coverage.length - incomplete.length}/${coverage.length} passed · ${sourceGaps.length} source gaps across ${incompleteSources.length} incomplete sources.` +
      (incomplete.length ? ` Open: ${incomplete.map(item => `${item.id} (${item.status})`).join(', ')}.` : '')
    : ''
  const prComment = prCommentMarkdown(plan, items, state, text, counts, runId, media, coverageSummary, legResultSummary)
  const html = offlineHtml(baseHtml, state, recommendations, media, runId)
  const scratch = await mkdtemp(join(tmpdir(), 'qa-run-export-'))
  try {
    await mkdir(join(scratch, 'evidence'))
    await Promise.all(assets.map((asset, index) => writeFile(join(scratch, media[index].path), asset.bytes)))
    await writeFile(join(scratch, 'index.html'), html)
    await writeFile(join(scratch, 'report.md'), report)
    await writeFile(join(scratch, 'pr-comment.md'), prComment)
    await writeFile(join(scratch, 'manifest.json'), JSON.stringify({
      runId,
      plan,
      counts,
      results: state,
      checks: items.map(item => ({ key: item.key, id: item.check.id, criteriaMapping: item.check.criteriaMapping, links: item.check.links, verdict: state[item.key].verdict, notes: state[item.key].notes, evidence: media.filter(asset => asset.checkKey === item.key) })),
      media,
      ...(execution ? { execution: { schemaVersion: 1, ...execution } } : {})
    }, null, 2))
    const archive = join(scratch, 'bundle.zip')
    const zipped = spawnSync('zip', ['-q', '-r', archive, 'index.html', 'report.md', 'pr-comment.md', 'manifest.json', 'evidence'], { cwd: scratch, encoding: 'utf8' })
    if (zipped.status !== 0) throw new Error(zipped.stderr || 'ZIP export failed')
    return { bytes: await readFile(archive), counts, report }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
