import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { addCoverageCheck } from '../qa-plan/plan.js'
import type { QaPlan } from '../qa-plan/plan.js'
import type { Leg, QaEvent, QaRunIdentity } from './contracts.js'
import { QaEventSchema, QaJournalEntrySchema, QaRunIdentitySchema } from './contracts.js'
import { createQaRun } from './engine.js'

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const timestamp = (): string => new Date().toISOString()

type AssetEvent = Extract<QaEvent, { type: 'asset' }>

export type OpenRunOptions = {
  readonly plan: QaPlan
  readonly raw: string
  readonly appUrl: string
  readonly runtimeIdentity: string | undefined
  readonly resume?: string | undefined
  readonly root?: string | undefined
}

function saveFile(path: string, bytes: string | Buffer): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // A process owned by another user still exists even when signalling is denied.
    return error instanceof Error && 'code' in error && error.code === 'EPERM'
  }
}

function sqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const errcode = 'errcode' in error ? error.errcode : undefined
  return (
    (typeof errcode === 'number' && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) ||
    /database is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test(error.message)
  )
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sameFile(
  left: NonNullable<ReturnType<typeof lstatSync>>,
  right: NonNullable<ReturnType<typeof lstatSync>>
): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/** Remove a stale marker without deleting a replacement that appeared after it was inspected. */
function removeStaleMarker(lock: string): void {
  let before: ReturnType<typeof lstatSync>
  try {
    before = lstatSync(lock)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (!before.isFile()) throw new Error('The run writer marker is not a regular file; it was left untouched.')
  const raw = readFileSync(lock, 'utf8').trim()
  const afterRead = lstatSync(lock)
  if (!afterRead.isFile() || !sameFile(before, afterRead))
    throw new Error('The run writer marker changed while checking stale ownership; retry acquisition.')
  const pid = /^\d+$/.test(raw) ? Number(raw) : undefined
  if (pid !== undefined && pid > 0 && processAlive(pid))
    throw new Error(`Run directory is locked by a legacy process (${String(pid)}).`)

  const stale = `${lock}.${randomUUID()}.stale`
  renameSync(lock, stale)
  const moved = lstatSync(stale)
  if (!sameFile(moved, before)) {
    const replacement = readFileSync(stale, 'utf8').trim()
    const replacementPid = /^\d+$/.test(replacement) ? Number(replacement) : undefined
    try {
      linkSync(stale, lock)
    } catch (error) {
      throw new Error('Could not restore a replaced run writer marker.', { cause: error })
    }
    rmSync(stale, { force: true })
    if (replacementPid !== undefined && replacementPid > 0 && processAlive(replacementPid))
      throw new Error(`Run directory is locked by a legacy process (${String(replacementPid)}).`)
    throw new Error('The run writer marker changed during stale-lock recovery; retry acquisition.')
  }
  rmSync(stale, { force: true })
}

/** Acquire a SQLite write transaction; the OS releases it after normal exit or a crash. */
export async function acquireWriterLock(lock: string, timeoutMs = 120_000): Promise<() => void> {
  const canonical = join(realpathSync(dirname(lock)), basename(lock))
  const { DatabaseSync } = await import('node:sqlite')
  const database = new DatabaseSync(`${canonical}.sqlite`)
  const until = Date.now() + timeoutMs
  let acquired = false
  try {
    while (Date.now() <= until) {
      try {
        database.exec('BEGIN IMMEDIATE')
        acquired = true
        break
      } catch (error) {
        if (!sqliteBusy(error)) throw error
      }
      await delay(Math.min(50, Math.max(1, until - Date.now())))
    }
    if (!acquired) throw new Error('Run directory is locked by another process.')
  } catch (error) {
    database.close()
    throw error
  }

  let released = false
  let markerOwned = false
  const release = (): void => {
    if (released) return
    released = true
    process.removeListener('exit', release)
    try {
      if (markerOwned && existsSync(canonical) && readFileSync(canonical, 'utf8').trim() === String(process.pid))
        rmSync(canonical, { force: true })
    } catch {
      /* Closing the SQLite connection still releases the process lock. */
    }
    try {
      database.close()
    } catch {
      /* The OS releases the SQLite lock when the process exits. */
    }
  }

  try {
    if (existsSync(canonical)) removeStaleMarker(canonical)
    writeFileSync(canonical, String(process.pid), { mode: 0o600, flag: 'wx', flush: true })
    markerOwned = true
    process.once('exit', release)
    return release
  } catch (error) {
    release()
    throw error
  }
}

/** QA run state belongs to the checkout, so keep it under the shared Git directory. */
export function defaultRunRoot(base = process.env['INIT_CWD'] ?? process.cwd()): string {
  const result = spawnSync('git', ['-C', base, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error('QA run state requires a Git checkout; set QA_RUN_STATE_DIR to use another location.')
  }
  return join(resolve(base, result.stdout.trim()), 'qa-runs')
}

export async function openRun(options: OpenRunOptions) {
  const { plan, raw, appUrl, runtimeIdentity, resume } = options
  const root = options.root ?? process.env['QA_RUN_STATE_DIR'] ?? defaultRunRoot()
  if (plan.execution === undefined) throw new Error('A run store requires a structured execution plan.')
  if (plan.execution.runtime.identity !== runtimeIdentity) {
    throw new Error('Set QA_RUN_RUNTIME_IDENTITY to the freshly verified runtime identity from the execution plan.')
  }
  const identityPath = 'identity.json'
  const expected = {
    prUrl: plan.pr.url.url,
    headSha: plan.pr.headSha,
    planSha256: sha256(raw),
    appUrl,
    runtimeIdentity,
  }
  const identity: QaRunIdentity = QaRunIdentitySchema.parse(
    resume === undefined
      ? { schemaVersion: 1, runId: randomUUID(), createdAt: timestamp(), ...expected }
      : JSON.parse(readFileSync(join(resume, identityPath), 'utf8'))
  )
  const matches = {
    prUrl: identity.prUrl === expected.prUrl,
    headSha: identity.headSha === expected.headSha,
    planSha256: identity.planSha256 === expected.planSha256,
    appUrl: identity.appUrl === expected.appUrl,
    runtimeIdentity: identity.runtimeIdentity === expected.runtimeIdentity,
  }
  for (const [name, value] of Object.entries(matches)) {
    if (!value) throw new Error(`Cannot resume: ${name} differs from the saved run.`)
  }

  const prUrl = new URL(identity.prUrl)
  const repo = prUrl.pathname
    .split('/')
    .slice(1, 3)
    .join('-')
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .slice(0, 100)
  const directory = resolve(
    resume ??
      join(
        root,
        `repo-${repo}-${sha256(`${prUrl.origin}${prUrl.pathname.split('/').slice(0, 3).join('/')}`).slice(0, 10)}`,
        String(plan.pr.number),
        identity.runId
      )
  )
  if (resume === undefined) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    saveFile(join(directory, identityPath), JSON.stringify(identity, null, 2))
    saveFile(join(directory, 'plan.json'), raw)
  }
  const lock = join(directory, 'writer.lock')
  const release = await acquireWriterLock(lock)
  const journal = join(directory, 'events.jsonl')
  const assetsDir = join(directory, 'evidence')
  const bundleDir = join(directory, 'bundles')
  const run = createQaRun(plan.execution, identity.headSha)
  let currentPlan = plan

  function apply(event: QaEvent, persist: () => void): void {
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
        apply(entry.event, () => undefined)
      }
      if (lastLine < bytes.length) truncateSync(journal, lastLine)
    }
    for (const asset of run.snapshot().assets) readAsset(asset)
    const bundle = run.snapshot().bundleSha256
    if (bundle !== undefined) readBundle(bundle)
  } catch (error) {
    process.removeListener('exit', release)
    release()
    throw error
  }

  let failed = false
  function record(input: unknown): QaEvent {
    if (failed) throw new Error('The journal write failed. Restart the run to reconcile the last checkpoint.')
    const event = QaEventSchema.parse(input)
    const entry = QaJournalEntrySchema.parse({
      schemaVersion: 1,
      runId: identity.runId,
      recordedAt: timestamp(),
      event,
    })
    apply(event, () => {
      try {
        appendFileSync(journal, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true })
      } catch (error) {
        failed = true
        throw error
      }
    })
    return event
  }

  function readAsset(asset: AssetEvent): Buffer {
    const bytes = readFileSync(join(assetsDir, asset.id))
    if (sha256(bytes) !== asset.sha256) throw new Error(`Evidence failed integrity verification: ${asset.id}`)
    return bytes
  }
  function addAsset(input: {
    id: string
    checkId: string
    leg: Leg | null
    name: string
    type: string
    bytes: Buffer
  }): void {
    const event = QaEventSchema.parse({
      type: 'asset',
      id: input.id,
      checkId: input.checkId,
      leg: input.leg,
      name: input.name,
      mediaType: input.type,
      sha256: sha256(input.bytes),
    })
    saveFile(join(assetsDir, input.id), input.bytes)
    record(event)
  }
  function readBundle(hash: string): Buffer {
    const bytes = readFileSync(join(bundleDir, `${hash}.zip`))
    if (sha256(bytes) !== hash) throw new Error('Exported bundle failed integrity verification.')
    return bytes
  }
  function saveBundle(bytes: Buffer): string {
    const hash = sha256(bytes)
    saveFile(join(bundleDir, `${hash}.zip`), bytes)
    record({ type: 'export', bundleSha256: hash })
    return hash
  }
  function summary() {
    const value = run.summary(identity.runId, identity.createdAt, timestamp())
    saveFile(join(directory, 'summary.json'), `${JSON.stringify(value, null, 2)}\n`)
    return value
  }

  return {
    ...run,
    identity,
    directory,
    record,
    readAsset,
    addAsset,
    readBundle,
    saveBundle,
    summary,
    plan: () => currentPlan,
    close: release,
  }
}

export type RunStore = Awaited<ReturnType<typeof openRun>>
