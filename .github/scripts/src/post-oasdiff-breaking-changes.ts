#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { Octokit } from '@octokit/rest'
import {
  BreakingChangeResultsSchema,
  assertOverrideLabelMatchesGuard,
  postOrUpdateComment,
  renderBreakingChangesComment,
  resolvePullRequestNumber,
} from './lib/oasdiff-comment.js'

/** Reads a required environment variable, failing with a clear error when missing. */
function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Required environment variable ${name} is not set`)
  }
  return value
}

/** Parses an optional positive integer environment variable. */
function parseOptionalInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/** Posts the breaking-change comment for the PR that triggered the workflow_run event. */
async function main(): Promise<void> {
  const token = requireEnv('GITHUB_TOKEN')
  const repository = requireEnv('GITHUB_REPOSITORY')
  const resultsPath = process.env.RESULTS_PATH ?? 'breaking-results.json'

  let raw: string
  try {
    raw = readFileSync(resultsPath, 'utf8')
  } catch {
    console.log(`No results file at ${resultsPath} — the detection artifact was not produced. Nothing to do.`)
    return
  }

  const results = BreakingChangeResultsSchema.parse(JSON.parse(raw))
  // The in-repo label guard polices exactly one label name; refuse to render
  // results whose override label diverges from it.
  assertOverrideLabelMatchesGuard(results)
  const [owner, repo] = repository.split('/')

  const octokit = new Octokit({ auth: token })
  const prNumber = await resolvePullRequestNumber(octokit, owner, repo, {
    prNumber: parseOptionalInt(process.env.PR_NUMBER),
    headSha: process.env.PR_HEAD_SHA,
    headBranch: process.env.PR_HEAD_BRANCH,
    headRepo: process.env.PR_HEAD_REPO,
  })

  if (!prNumber) {
    console.warn(
      'Could not determine PR number from workflow_run event or API lookup. ' +
        'Breaking change results are available in the workflow run artifacts.'
    )
    return
  }

  await postOrUpdateComment(octokit, owner, repo, prNumber, renderBreakingChangesComment(results))
}

main().catch((error: unknown) => {
  console.error('Error:', error)
  process.exit(1)
})
