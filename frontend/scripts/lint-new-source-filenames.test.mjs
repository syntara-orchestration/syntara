import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import test from 'node:test'
import { checkAddedSourceFilenames } from './lint-new-source-filenames.mjs'

const sourceRoot = 'frontend/packages/syntara-ui/src'

function git(repository, args) {
  return execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim()
}

function createFixture(t) {
  const repository = mkdtempSync(join(tmpdir(), 'syntara-new-filename-'))
  t.after(() => rmSync(repository, { recursive: true, force: true }))

  git(repository, ['init', '--quiet'])
  git(repository, ['config', 'user.name', 'Filename Policy Test'])
  git(repository, ['config', 'user.email', 'filename-policy@example.invalid'])

  const legacyPath = posix.join(sourceRoot, 'legacyFeature', 'ExistingCamelCase.tsx')
  const legacyFile = join(repository, ...legacyPath.split('/'))
  mkdirSync(join(legacyFile, '..'), { recursive: true })
  writeFileSync(legacyFile, 'export const existingLegacyFile = true;\n')
  git(repository, ['add', '--', legacyPath])
  git(repository, ['commit', '--quiet', '-m', 'add legacy fixture'])

  return { repository, base: git(repository, ['rev-parse', 'HEAD']), legacyFile, legacyPath }
}

function addAndCommit(repository, sourcePath, contents) {
  const filePath = join(repository, ...sourcePath.split('/'))
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, contents)
  git(repository, ['add', '--', sourcePath])
  git(repository, ['commit', '--quiet', '-m', 'add source fixture'])
  return git(repository, ['rev-parse', 'HEAD'])
}

test('accepts a new kebab-case file and leaves an unchanged legacy filename untouched', async (t) => {
  const { repository, base, legacyFile, legacyPath } = createFixture(t)
  const addedPath = posix.join(sourceRoot, 'legacyFeature', 'new-workflow.test.tsx')
  let head = addAndCommit(repository, addedPath, 'export const newWorkflow = true;\n')
  const indexPath = posix.join(sourceRoot, 'legacyFeature', 'index.jsx')
  head = addAndCommit(repository, indexPath, 'export const entryPoint = true;\n')

  const result = await checkAddedSourceFilenames({ repository, base, head })

  assert.deepEqual(new Set(result.checkedFiles), new Set([addedPath, indexPath]))
  assert.equal(result.errorCount, 0)
  assert.deepEqual(result.messages, [])
  assert.equal(existsSync(legacyFile), true)
  assert.equal(result.checkedFiles.includes(legacyPath), false)
})

test('rejects a new camel-case filename inside a legacy directory', async (t) => {
  const { repository, base, legacyFile } = createFixture(t)
  const addedPath = posix.join(sourceRoot, 'legacyFeature', 'NewWorkflow.test.tsx')
  const head = addAndCommit(repository, addedPath, 'export const newWorkflow = true;\n')

  const result = await checkAddedSourceFilenames({ repository, base, head })

  assert.deepEqual(result.checkedFiles, [addedPath])
  assert.equal(result.errorCount, 1)
  assert.ok(result.messages.some((message) => message.ruleId === 'unicorn/filename-case'))
  assert.equal(existsSync(legacyFile), true)
})
