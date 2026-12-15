import { describe, it, expect, beforeEach } from 'vitest'
import { http, HttpResponse } from 'msw/http'
import { Octokit } from '@octokit/rest'
import { server } from '../../__tests__/setup.js'
import {
  BreakingChangeResultsSchema,
  COMMENT_MARKER,
  assertOverrideLabelMatchesPolicy,
  escapeMarkdown,
  postOrUpdateComment,
  renderBreakingChangesComment,
  resolvePullRequestNumber,
  type BreakingChangeResults,
} from '../oasdiff-comment.js'

/** Builds a valid results object, overriding fields per test case. */
function makeResults(overrides: Partial<BreakingChangeResults> = {}): BreakingChangeResults {
  return BreakingChangeResultsSchema.parse({
    has_breaking_changes: true,
    override_applied: false,
    override_label: 'breaking-change-approved',
    oasdiff_version: '1.18.5',
    base_ref: 'devel',
    head_ref: 'feature/poc',
    spec_path: 'backend/src/syntara/schemas/openapi.yaml',
    changes: [],
    ...overrides,
  })
}

/**
 * Breaking-change records as oasdiff actually emits them for a spec whose
 * property names contain Markdown and HTML metacharacters — reproduces the
 * injection payload end-to-end through the renderer.
 */
const craftedChanges = [
  {
    text: 'removed the request property `<img src=x onerror=alert(1)> [click](https://example.com/phish)`',
    taxonomy_category: 'Category 3: Request Contract Tightening',
    path: '/items',
    method: 'POST',
  },
  {
    text: 'removed the optional property `![](https://tracker.example/pixel)` from the response with the `200` status',
    taxonomy_category: 'Category 2: Response Field Removal',
    path: '/items',
    method: 'POST',
  },
]

describe('escapeMarkdown', () => {
  it('escapes HTML metacharacters to entities', () => {
    expect(escapeMarkdown('<img src=x onerror=alert(1)>')).toBe('&lt;img src=x onerror=alert(1)&gt;')
  })

  it('escapes Markdown link and image syntax', () => {
    expect(escapeMarkdown('[click](https://example.com/phish)')).toBe('&#91;click&#93;(https://example.com/phish)')
    expect(escapeMarkdown('![](https://tracker.example/pixel)')).toBe('!&#91;&#93;(https://tracker.example/pixel)')
  })

  it('escapes backticks to prevent inline-code breakout', () => {
    expect(escapeMarkdown('`code`')).toBe('&#96;code&#96;')
  })

  it('escapes quotes and ampersands', () => {
    expect(escapeMarkdown('"a" & \'b\'')).toBe('&quot;a&quot; &amp; &#039;b&#039;')
  })

  it('leaves plain spec content untouched', () => {
    expect(escapeMarkdown('removed property user_id from /items')).toBe('removed property user_id from /items')
  })

  it('replaces line separators with spaces so text cannot start new Markdown blocks', () => {
    expect(escapeMarkdown('a\r\nb\nc\rd\u2028e\u2029f')).toBe('a b c d e f')
  })
})

describe('renderBreakingChangesComment', () => {
  it('regression: Markdown metacharacters in spec-derived values do not survive unescaped', () => {
    const body = renderBreakingChangesComment(makeResults({ changes: craftedChanges }))

    // No raw HTML tags, link syntax, or image syntax from the crafted spec.
    expect(body).not.toContain('<img')
    expect(body).not.toContain('[click](https://example.com/phish)')
    expect(body).not.toContain('![](https://tracker.example/pixel)')

    // The payloads are present but neutralized as HTML entities.
    expect(body).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(body).toContain('&#91;click&#93;(https://example.com/phish)')
  })

  it('regression: newlines in spec-derived text cannot start a new Markdown block', () => {
    const body = renderBreakingChangesComment(
      makeResults({
        changes: [
          {
            // A heading needs no unescaped metacharacters — only a line
            // start — so an unescaped newline is enough to inject a block.
            text: 'removed property user_id\n\n# Injected Heading\n\n    indented code block',
            taxonomy_category: 'Category 2: Response Field Removal',
            path: '/items',
            method: 'POST',
          },
        ],
      })
    )

    // Neither the heading nor the indented code block may start its own line.
    expect(body).not.toContain('\n\n# Injected Heading')
    expect(body).not.toMatch(/\n {4}indented code block/)
    // The payload stays on one list-item line with separators as spaces.
    expect(body).toMatch(/user_id\s+# Injected Heading\s+indented code block/)
  })

  it('preserves the trusted comment structure', () => {
    const body = renderBreakingChangesComment(makeResults({ changes: craftedChanges }))

    expect(body).toContain(COMMENT_MARKER)
    expect(body).toContain('## Breaking Changes Detected')
    expect(body).toContain('### Category 3: Request Contract Tightening')
    expect(body).toContain('**POST /items** —')
    expect(body).toContain('must apply the `breaking-change-approved` label')
  })

  it('renders the override notice when the override label is applied', () => {
    const body = renderBreakingChangesComment(makeResults({ changes: craftedChanges, override_applied: true }))

    expect(body).toContain('> **Override applied:** The `breaking-change-approved` label is present.')
  })

  it('renders a clean summary when there are no breaking changes', () => {
    const body = renderBreakingChangesComment(makeResults({ has_breaking_changes: false }))

    expect(body).toContain('## No Breaking Changes')
    expect(body).toContain('oasdiff found no breaking changes in `backend/src/syntara/schemas/openapi.yaml`.')
    expect(body).not.toContain('## Breaking Changes Detected')
  })

  it('escapes metacharacters in the footer metadata', () => {
    const body = renderBreakingChangesComment(makeResults({ spec_path: 'spec`[x](y)<z>.yaml', base_ref: 'devel`<b>' }))

    expect(body).not.toContain('spec`')
    expect(body).not.toContain('devel`')
    expect(body).toContain('&#96;')
  })
})

describe('assertOverrideLabelMatchesPolicy', () => {
  it('passes when the detection workflow reports the policy label name', () => {
    expect(() => assertOverrideLabelMatchesPolicy(makeResults())).not.toThrow()
  })

  it('throws when the detection workflow reports a different override label', () => {
    expect(() => assertOverrideLabelMatchesPolicy(makeResults({ override_label: 'some-other-label' }))).toThrow(
      /some-other-label/
    )
    expect(() => assertOverrideLabelMatchesPolicy(makeResults({ override_label: 'some-other-label' }))).toThrow(
      /breaking-change-approved/
    )
  })
})

describe('resolvePullRequestNumber', () => {
  const octokit = new Octokit()

  beforeEach(() => {
    server.use(
      http.get('https://api.github.com/repos/owner/repo/pulls', () =>
        HttpResponse.json([
          {
            number: 41,
            head: { sha: 'other-sha', ref: 'feature/other', repo: { full_name: 'someone/repo' } },
          },
          {
            number: 42,
            head: { sha: 'head-sha-123', ref: 'feature/poc', repo: { full_name: 'contributor/fork' } },
          },
        ])
      )
    )
  })

  it('returns the workflow_run PR number without an API call when present', async () => {
    const number = await resolvePullRequestNumber(octokit, 'owner', 'repo', { prNumber: 42 })
    expect(number).toBe(42)
  })

  it('falls back to head SHA lookup for fork PRs with an empty pull_requests array', async () => {
    const number = await resolvePullRequestNumber(octokit, 'owner', 'repo', { headSha: 'head-sha-123' })
    expect(number).toBe(42)
  })

  it('falls back to head branch and repository when the SHA does not match', async () => {
    const number = await resolvePullRequestNumber(octokit, 'owner', 'repo', {
      headSha: 'unknown-sha',
      headBranch: 'feature/poc',
      headRepo: 'contributor/fork',
    })
    expect(number).toBe(42)
  })

  it('returns undefined when no open PR matches', async () => {
    const number = await resolvePullRequestNumber(octokit, 'owner', 'repo', {
      headSha: 'unknown-sha',
      headBranch: 'feature/missing',
    })
    expect(number).toBeUndefined()
  })
})

describe('postOrUpdateComment', () => {
  const octokit = new Octokit()
  const commentUrl = 'https://api.github.com/repos/owner/repo/issues/42/comments'

  it('updates the existing marked comment instead of creating a duplicate', async () => {
    const requests: string[] = []
    server.use(
      http.get(commentUrl, () => HttpResponse.json([{ id: 7, body: `${COMMENT_MARKER}\n\nold body` }])),
      http.patch('https://api.github.com/repos/owner/repo/issues/comments/7', async ({ request }) => {
        requests.push(`PATCH ${request.url}`)
        return HttpResponse.json({})
      }),
      http.post(commentUrl, async () => {
        requests.push('POST create')
        return HttpResponse.json({})
      })
    )

    await postOrUpdateComment(octokit, 'owner', 'repo', 42, `${COMMENT_MARKER}\n\nnew body`)

    expect(requests).toEqual(['PATCH https://api.github.com/repos/owner/repo/issues/comments/7'])
  })

  it('creates a comment when no marked comment exists yet', async () => {
    const requests: string[] = []
    server.use(
      http.get(commentUrl, () => HttpResponse.json([{ id: 8, body: 'unrelated human comment' }])),
      http.post(commentUrl, async () => {
        requests.push('POST create')
        return HttpResponse.json({})
      })
    )

    await postOrUpdateComment(octokit, 'owner', 'repo', 42, `${COMMENT_MARKER}\n\nnew body`)

    expect(requests).toEqual(['POST create'])
  })
})
