import { z } from 'zod'
import type { Octokit } from '@octokit/rest'

/** HTML comment marker identifying the breaking-change bot comment to create or update. */
export const COMMENT_MARKER = '<!-- oasdiff-breaking-change-check -->'

/** Validates a single oasdiff breaking-change record from the detection artifact. */
const ChangeSchema = z.object({
  text: z.string(),
  taxonomy_category: z.string(),
  path: z.string().default(''),
  method: z.string().default(''),
})

/**
 * Validates the breaking-change-results artifact produced by the shared
 * ansible/actions oasdiff detection workflow.
 */
export const BreakingChangeResultsSchema = z.object({
  has_breaking_changes: z.boolean(),
  override_applied: z.boolean(),
  override_label: z.string(),
  oasdiff_version: z.string(),
  base_ref: z.string(),
  head_ref: z.string(),
  spec_path: z.string(),
  changes: z.array(ChangeSchema),
})

export type BreakingChange = z.infer<typeof ChangeSchema>
export type BreakingChangeResults = z.infer<typeof BreakingChangeResultsSchema>

/**
 * The privileged override label name from the breaking change policy
 * (backend/docs/standards/openapi-spec-management.md). Authorization to
 * apply it is enforced separately by the approval-label authorization
 * workflow.
 */
export const POLICY_OVERRIDE_LABEL = 'breaking-change-approved'

/**
 * Fails when the detection workflow reports an override label that differs
 * from the policy's privileged label name. Any other label cannot be
 * sanctioned, so a diverging gate would advertise an override path that can
 * never work — fail loudly instead of rendering it.
 */
export function assertOverrideLabelMatchesPolicy(results: BreakingChangeResults): void {
  if (results.override_label !== POLICY_OVERRIDE_LABEL) {
    throw new Error(
      `Detection workflow reported override label "${results.override_label}", ` +
        `but the breaking change policy allows "${POLICY_OVERRIDE_LABEL}". ` +
        'Pin override-label in openapi-breaking-changes.yml so the gate cannot diverge from the policy.'
    )
  }
}

/**
 * Escapes Markdown- and HTML-sensitive characters in spec-derived values.
 *
 * oasdiff change records embed contributor-controlled spec content (property
 * names, paths, enum and default values) verbatim in their `text`, `path`, and
 * `method` fields. Rendering those raw into a PR comment would let a crafted
 * OpenAPI spec inject Markdown links, images, or HTML into a bot comment posted
 * with `pull-requests: write`. Each escape below closes one injection class:
 *
 * - line separators (`\r`, `\n`, U+2028, U+2029) — replaced with spaces so
 *   crafted text cannot terminate the current block and start headings,
 *   lists, or code blocks
 * - `& < > " '` — HTML entities, preventing tag and attribute injection
 * - `` ` `` — inline-code breakout
 * - `[ ]` — Markdown link and image syntax
 */
export function escapeMarkdown(value: string): string {
  return value
    .replaceAll(/\r\n|[\r\n\u2028\u2029]/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
    .replaceAll('`', '&#96;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
}

/**
 * Renders the breaking-change PR comment from structured results.
 * All spec-derived values are escaped; only fixed boilerplate is trusted as Markdown.
 */
export function renderBreakingChangesComment(results: BreakingChangeResults): string {
  const esc = escapeMarkdown
  const lines: string[] = [COMMENT_MARKER, '']

  if (results.has_breaking_changes) {
    lines.push('## Breaking Changes Detected', '')
    lines.push(
      `oasdiff found ${results.changes.length} breaking change(s) in \`${esc(results.spec_path)}\` ([category definitions](https://github.com/ansible/handbook/pull/1628)):`,
      ''
    )

    const byCategory = new Map<string, BreakingChange[]>()
    for (const change of results.changes) {
      const existing = byCategory.get(change.taxonomy_category) ?? []
      existing.push(change)
      byCategory.set(change.taxonomy_category, existing)
    }

    for (const [category, changes] of byCategory) {
      lines.push(`### ${esc(category)}`, '')
      for (const change of changes) {
        const location = [change.method, change.path].filter(Boolean).join(' ')
        lines.push(`- ${location ? `**${esc(location)}** — ` : ''}${esc(change.text)}`)
      }
      lines.push('')
    }

    lines.push('---', '')
    lines.push('To proceed with an intentional breaking change, a member of')
    lines.push('[Staff Engineering Leads](https://github.com/orgs/ansible/teams/ansible-staff-eng-leads)')
    lines.push(`must apply the \`${esc(results.override_label)}\` label after completing the`)
    lines.push('API Change Approval Process in the engineering handbook.')

    if (results.override_applied) {
      lines.push('')
      lines.push(
        `> **Override applied:** The \`${esc(results.override_label)}\` label is present. This PR will pass the breaking change check with a warning.`
      )
    }
  } else {
    lines.push('## No Breaking Changes', '')
    lines.push(`oasdiff found no breaking changes in \`${esc(results.spec_path)}\`.`)
  }

  lines.push(
    '',
    `<sub>oasdiff v${esc(results.oasdiff_version)} | base: \`${esc(results.base_ref)}\` | spec: \`${esc(results.spec_path)}\`</sub>`,
    ''
  )

  return lines.join('\n')
}

/** Inputs for resolving the PR that triggered a workflow_run event. */
export interface PrResolutionInput {
  /** PR number from `workflow_run.pull_requests[0]`, when populated. */
  prNumber?: number
  /** Head SHA of the triggering run, used as the primary lookup fallback. */
  headSha?: string
  /** Head branch name, used as the secondary lookup fallback. */
  headBranch?: string
  /** Full name of the head repository, disambiguating same-named fork branches. */
  headRepo?: string
}

/**
 * Resolves the PR number for a workflow_run event. `pull_requests[]` is often
 * empty for fork PRs, so falls back to searching open PRs by head SHA, then by
 * head branch plus repository.
 */
export async function resolvePullRequestNumber(
  octokit: Octokit,
  owner: string,
  repo: string,
  input: PrResolutionInput
): Promise<number | undefined> {
  if (input.prNumber) {
    return input.prNumber
  }
  if (!input.headSha && !input.headBranch) {
    return undefined
  }

  const { data: pulls } = await octokit.rest.pulls.list({
    owner,
    repo,
    state: 'open',
    sort: 'updated',
    direction: 'desc',
    per_page: 100,
  })

  const bySha = input.headSha ? pulls.find((pr) => pr.head.sha === input.headSha) : undefined
  if (bySha) {
    return bySha.number
  }

  const byBranch = pulls.find(
    (pr) =>
      (!input.headBranch || pr.head.ref === input.headBranch) &&
      (!input.headRepo || pr.head.repo?.full_name === input.headRepo)
  )
  return byBranch?.number
}

/** Creates the breaking-change comment, or replaces the existing marked comment. */
export async function postOrUpdateComment(
  octokit: Octokit,
  owner: string,
  repo: string,
  prNumber: number,
  body: string
): Promise<void> {
  const { data: comments } = await octokit.rest.issues.listComments({
    owner,
    repo,
    issue_number: prNumber,
    per_page: 100,
  })

  const existing = comments.find((comment) => comment.body?.includes(COMMENT_MARKER))

  if (existing) {
    await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: existing.id,
      body,
    })
    console.log(`Updated comment ${existing.id} on PR #${prNumber}`)
  } else {
    await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    })
    console.log(`Created new comment on PR #${prNumber}`)
  }
}
