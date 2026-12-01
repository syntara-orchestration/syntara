import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { addCoverageCheck, createQaRun, QaEventSchema, QaJournalEntrySchema, QaRunIdentitySchema } from './run-module.mjs'

export const sha256 = value => createHash('sha256').update(value).digest('hex')
const timestamp = () => new Date().toISOString()

function saveFile(path, bytes) {
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

export function openRun({ plan, raw, appUrl, resume, runtimeIdentity, root = process.env.QA_RUN_STATE_DIR }) {
  if (plan.execution.runtime.identity !== runtimeIdentity) {
    throw new Error('Set QA_RUN_RUNTIME_IDENTITY to the freshly verified runtime identity from the execution plan.')
  }
  const identityPath = 'identity.json'
  const expected = {
    prUrl: plan.pr.url.url, headSha: plan.pr.headSha, planSha256: sha256(raw), appUrl, runtimeIdentity
  }
  const identity = QaRunIdentitySchema.parse(resume
    ? JSON.parse(readFileSync(join(resume, identityPath), 'utf8'))
    : { schemaVersion: 1, runId: randomUUID(), createdAt: timestamp(), ...expected })
  for (const [name, value] of Object.entries(expected)) {
    if (identity[name] !== value) throw new Error(`Cannot resume: ${name} differs from the saved run.`)
  }

  const prUrl = new URL(identity.prUrl)
  const repo = prUrl.pathname.split('/').slice(1, 3).join('-').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 100)
  const directory = resolve(resume ?? join(root || join(homedir(), '.local', 'state', 'qa-pr-run'),
    `repo-${repo}-${sha256(prUrl.origin + prUrl.pathname.split('/').slice(0, 3).join('/')).slice(0, 10)}`,
    String(plan.pr.number), identity.runId))
  if (!resume) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    saveFile(join(directory, identityPath), JSON.stringify(identity, null, 2))
    saveFile(join(directory, 'plan.json'), raw)
  }
  const lock = join(directory, 'writer.lock')
  const fd = openSync(lock, 'wx', 0o600)
  try { writeFileSync(fd, String(process.pid), { flush: true }) } finally { closeSync(fd) }
  const release = () => rmSync(lock, { force: true })
  process.once('exit', release)
  const journal = join(directory, 'events.jsonl')
  const assetsDir = join(directory, 'evidence')
  const bundleDir = join(directory, 'bundles')
  const run = createQaRun(plan.execution, identity.headSha)
  let currentPlan = plan
  function apply(event, persist) {
    const amended = event.type === 'supplement' ? addCoverageCheck(currentPlan, event) : currentPlan
    run.apply(event, persist)
    currentPlan = amended
  }

  try {
    mkdirSync(assetsDir, { mode: 0o700, recursive: true })
    mkdirSync(bundleDir, { mode: 0o700, recursive: true })
    if (existsSync(journal)) {
      const bytes = readFileSync(journal)
      const lastLine = bytes.lastIndexOf(10) + 1
      for (const line of bytes.subarray(0, lastLine).toString().split('\n').slice(0, -1)) {
        const entry = QaJournalEntrySchema.parse(JSON.parse(line))
        if (entry.runId !== identity.runId) throw new Error('Journal belongs to a different run.')
        apply(entry.event, () => {})
      }
      if (lastLine < bytes.length) truncateSync(journal, lastLine)
    }
    for (const asset of run.snapshot().assets) readAsset(asset)
    if (run.snapshot().bundleSha256) readBundle(run.snapshot().bundleSha256)
  } catch (error) {
    process.removeListener('exit', release)
    release()
    throw error
  }

  let failed = false
  function record(input) {
    if (failed) throw new Error('The journal write failed. Restart the run to reconcile the last checkpoint.')
    const event = QaEventSchema.parse(input)
    const entry = QaJournalEntrySchema.parse({ schemaVersion: 1, runId: identity.runId, recordedAt: timestamp(), event })
    apply(event, () => {
      try {
        appendFileSync(journal, JSON.stringify(entry) + '\n', { mode: 0o600, flush: true })
      } catch (error) {
        failed = true
        throw error
      }
    })
    return event
  }

  function readAsset(asset) {
    const bytes = readFileSync(join(assetsDir, asset.id))
    if (sha256(bytes) !== asset.sha256) throw new Error(`Evidence failed integrity verification: ${asset.id}`)
    return bytes
  }
  function addAsset({ id, checkId, leg, name, type, bytes }) {
    const event = QaEventSchema.parse({ type: 'asset', id, checkId, leg, name, mediaType: type, sha256: sha256(bytes) })
    saveFile(join(assetsDir, id), bytes)
    record(event)
  }
  function readBundle(hash) {
    const bytes = readFileSync(join(bundleDir, hash + '.zip'))
    if (sha256(bytes) !== hash) throw new Error('Exported bundle failed integrity verification.')
    return bytes
  }
  function saveBundle(bytes) {
    const hash = sha256(bytes)
    saveFile(join(bundleDir, hash + '.zip'), bytes)
    record({ type: 'export', bundleSha256: hash })
    return hash
  }
  function summary() {
    const value = run.summary(identity.runId, identity.createdAt, timestamp())
    saveFile(join(directory, 'summary.json'), JSON.stringify(value, null, 2) + '\n')
    return value
  }

  return { ...run, identity, directory, record, readAsset, addAsset, readBundle, saveBundle, summary, plan: () => currentPlan }
}
