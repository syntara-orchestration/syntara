import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { renderQaPlan, renderQaPlanFile, validateQaPlan } from '../src/qa-plan/plan.js'

const makeSection = (title: string, prefix: string, firstText: string) => ({
  title,
  checks: [
    {
      id: `${prefix}.first`,
      text: firstText,
      links: [{ label: 'Settings page', url: 'https://example.com/settings' }],
      criteriaMapping: ['Saved state persists'],
      state: {
        kind: 'persisted' as const,
        fixture: { id: 'settings.saved', status: 'verified' as const, evidence: 'Verified fixture record is present.' },
      },
    },
    {
      id: `${prefix}.second`,
      text: 'The saved value remains visible.',
      links: [],
      criteriaMapping: ['Saved value remains visible'],
      state: { kind: 'self-contained' as const, evidence: 'No persisted state is used.' },
    },
    {
      id: `${prefix}.third`,
      text: 'The page reports pending work.',
      links: [],
      criteriaMapping: ['Loading feedback'],
      state: { kind: 'self-contained' as const, evidence: 'No persisted state is used.' },
    },
    {
      id: `${prefix}.fourth`,
      text: 'Invalid input is rejected.',
      links: [],
      criteriaMapping: ['Validation feedback'],
      state: { kind: 'self-contained' as const, evidence: 'No persisted state is used.' },
    },
  ] as const,
})

const examplePlan = {
  schemaVersion: 2,
  pr: {
    number: 123,
    title: "Title </script><script>alert(1)</script> & friends $& $' $` $$ PLAN_BRANCH",
    branch: '<img src=x onerror=alert(1)>',
    headSha: '0123456789abcdef0123456789abcdef01234567',
    url: { label: 'PR #123', url: 'https://github.com/example/project/pull/123' },
  },
  sources: [
    {
      id: 'source.diff',
      kind: 'pull-request-diff',
      identity: 'Current pull request diff',
      retrievalStatus: 'complete',
      evidence: 'Read the current diff and changed-file list.',
      requirementIds: [],
      links: [],
    },
    {
      id: 'source.spec',
      kind: 'document',
      identity: 'Product behavior notes',
      retrievalStatus: 'partial',
      evidence: 'Retrieved the available sections.',
      requirementIds: [],
      links: [{ label: 'Behavior notes', url: 'https://example.org/behavior' }],
      gap: 'The linked appendix was unavailable.',
    },
  ],
  sections: [
    makeSection(
      '<svg onload=alert(1)> & title',
      'settings.saved',
      "Open the page, confirm <code>saved</code>, then verify reload behavior. $& $' $` $$ PLAN_BRANCH"
    ),
    makeSection('Loading', 'settings.loading', 'Verify loading feedback.'),
    makeSection('Errors', 'settings.errors', 'Verify validation feedback.'),
    makeSection('Permissions', 'settings.permissions', 'Verify access controls.'),
  ],
} as const

const templatePath = new URL('../../../.agents/skills/create-pr-test-plan/template.html', import.meta.url)
const template = await readFile(templatePath, 'utf8')
const multiSourcePlan: unknown = JSON.parse(
  await readFile(new URL('./fixtures/qa-plan-multiple-sources.json', import.meta.url), 'utf8')
)

await test('rendering is reproducible for fixed plan and generation ID and encodes boundaries', () => {
  const first = renderQaPlan(examplePlan, template, 'fixed-generation-123')
  const second = renderQaPlan(examplePlan, template, 'fixed-generation-123')
  assert.equal(first, second)
  assert.ok(first.includes('test-plan-pr-123-fixed-generation-123'))
  const titleText = `PR #${examplePlan.pr.number}: ${examplePlan.pr.title}`
  const jsTitle = JSON.stringify(titleText)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
  assert.ok(first.includes(`const planTitle  = ${jsTitle}`))
  assert.ok(first.includes('\\u003c/script\\u003e'))
  assert.equal(first.includes('</script><script>alert(1)'), false)
  assert.ok(first.includes('\\u0026lt;svg onload=alert(1)\\u0026gt;'))
  assert.ok(first.includes('&lt;img src=x onerror=alert(1)&gt;'))
  assert.ok(first.includes('$&amp; $&#39; $` $$ PLAN_BRANCH'))
  assert.equal(first.includes('PR #123: Title </script>'), false)
  assert.ok(first.includes('"links":[{"label":"Settings page"'))
  assert.ok(first.includes('$$ PLAN_BRANCH'))
  assert.equal(first.includes('PLAN_SOURCE_COVERAGE'), false)
  assert.ok(first.includes('Product behavior notes'))
  assert.ok(first.includes('data-status="partial"'))
})

await test('rendered structured plans show only the selected viewport legs', () => {
  const plan = validateQaPlan(multiSourcePlan)
  const firstCheck = plan.sections[0]?.checks[0]
  if (plan.execution === undefined || firstCheck === undefined) throw new Error('Expected a structured UI plan')
  const selectedPlan = {
    ...plan,
    execution: {
      ...plan.execution,
      checks: {
        ...plan.execution.checks,
        [firstCheck.id]: { kind: 'ui' as const, prerequisites: [], legs: ['desktop' as const] },
      },
    },
  }
  const html = renderQaPlan(selectedPlan, template, 'selected-legs-123', 'run')
  assert.ok(html.includes('"legs":["desktop"]'))
  assert.ok(html.includes("if (item.legs) details.push('  **Required legs:** '"))
  assert.ok(html.includes("desktop: 'Desktop', phone: 'Phone', backend: 'Backend'"))
})

await test('schema rejects malformed plans, links, duplicate check IDs, and unsupported markup', () => {
  assert.throws(() => validateQaPlan({ ...examplePlan, unexpected: true }))
  assert.throws(() => validateQaPlan({ ...examplePlan, sources: [] }))
  assert.throws(() =>
    validateQaPlan({
      ...examplePlan,
      sources: [{ ...examplePlan.sources[0], retrievalStatus: 'unavailable' }, examplePlan.sources[1]],
    })
  )
  const firstSection = examplePlan.sections[0]
  const firstCheck = firstSection.checks[0]
  assert.throws(() =>
    validateQaPlan({
      ...examplePlan,
      sections: [{ ...firstSection, checks: firstSection.checks.slice(0, 3) }, ...examplePlan.sections.slice(1)],
    })
  )
  const tooManyChecks = Array.from({ length: 9 }, (_, index) => ({ ...firstCheck, id: `check-${index}` }))
  assert.throws(() =>
    validateQaPlan({
      ...examplePlan,
      sections: [{ ...firstSection, checks: tooManyChecks }, ...examplePlan.sections.slice(1)],
    })
  )
  assert.throws(() =>
    validateQaPlan({
      ...examplePlan,
      sections: [
        {
          ...firstSection,
          checks: [firstCheck, { ...firstCheck, id: firstCheck.id }, ...firstSection.checks.slice(2)],
        },
        ...examplePlan.sections.slice(1),
      ],
    })
  )
  const badLink = {
    ...examplePlan,
    sections: [
      { ...firstSection, checks: [{ ...firstCheck, links: [{ label: 'javascript', url: 'javascript:alert(1)' }] }] },
      ...examplePlan.sections.slice(1),
    ],
  }
  assert.throws(() => validateQaPlan(badLink))
  const malformedMarkup = {
    ...examplePlan,
    sections: [{ ...firstSection, checks: [{ ...firstCheck, text: '<img src=x>' }] }, ...examplePlan.sections.slice(1)],
  }
  assert.throws(() => validateQaPlan(malformedMarkup))
})

await test('multiple user-selected sources retain identity, status, contributions, and gaps', () => {
  const parsed = validateQaPlan(multiSourcePlan)
  assert.deepEqual(
    parsed.sources.map((source) => [source.id, source.retrievalStatus]),
    [
      ['source.diff', 'complete'],
      ['source.record', 'partial'],
      ['source.tool-resource', 'unavailable'],
      ['source.denied-document', 'blocked'],
      ['source.uncertain-tool', 'unknown'],
    ]
  )
  const execution = parsed.execution
  if (execution === undefined) throw new Error('Example plan has no structured execution data.')
  const inferred = execution.requirements['requirement.changed-behavior']
  const formal = execution.requirements['requirement.saved-state']
  if (inferred === undefined || formal === undefined) throw new Error('Example plan is missing expected requirements.')
  assert.equal(inferred.basis, 'inferred-from-diff')
  assert.equal(formal.basis, 'formal')
  assert.deepEqual(
    execution.sourceGaps.map((gap) => gap.sourceId),
    ['source.record', 'source.tool-resource', 'source.denied-document', 'source.uncertain-tool']
  )
  formal.sourceIds = ['source.missing']
  assert.throws(() => validateQaPlan(parsed))
})

await test('wrong marker counts fail instead of publishing malformed HTML', () => {
  assert.throws(
    () => renderQaPlan(examplePlan, template.replace('PLAN_SOURCE_COVERAGE', 'removed'), 'fixed-generation-123'),
    /marker PLAN_SOURCE_COVERAGE/
  )
})

await test('an unverified fixture prevents final HTML publication', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-plan-test-'))
  context.after(async () => rm(directory, { recursive: true, force: true }))
  const input = join(directory, 'plan.json')
  const output = join(directory, 'plan.html')
  const firstSection = examplePlan.sections[0]
  const blockedPlan = {
    ...examplePlan,
    sections: [
      {
        ...firstSection,
        checks: [
          {
            ...firstSection.checks[0],
            state: {
              kind: 'persisted',
              fixture: { id: 'settings.saved', status: 'blocked', evidence: 'Local database is unavailable.' },
            },
          },
          ...firstSection.checks.slice(1),
        ],
      },
      ...examplePlan.sections.slice(1),
    ],
  }
  await writeFile(input, JSON.stringify(blockedPlan), 'utf8')
  await assert.rejects(renderQaPlanFile(input, output), /Required fixture evidence/)
  assert.deepEqual(await readdir(directory), ['plan.json'])
})
