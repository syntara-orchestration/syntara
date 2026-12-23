import { readFileSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parse } from 'yaml'
import { ComposeFileSchema } from './compose.js'
import type { ComposeFile } from './compose.js'
import {
  CancelledError,
  CORE_SHARED_SERVICES,
  GenerationSchema,
  HOST_SERVICES,
  InstanceRecordSchema,
  MCP_SHARED_SERVICES,
  OWNER_LABEL,
  ProcessNameSchema,
  SHARED_NETWORK,
  SHARED_PREFIX,
  SPEC_LABEL,
  SynError,
  UsageError,
} from './instance-contracts.js'
import type {
  HostRole,
  InstanceRecord,
  JournalEvent,
  MachineInfo,
  Mode,
  Operation,
  ProcessName,
  ProcessRecord,
  StartOptions,
} from './instance-contracts.js'
import {
  buildPlan,
  composeValue,
  containerPlan,
  firstFreeSlot,
  hostCommand,
  instanceId,
  instanceNames,
  lockLabel,
  lockPort,
  pollerPids,
  processEnvironment,
  SHARED_VARIABLES,
  slotPorts,
} from './instance-decide.js'
import type { ComposeService, LockName } from './instance-decide.js'
import {
  containersWithLabel,
  containerExists,
  imageExists,
  inspectContainer,
  inspectNetwork,
  inspectVolume,
  listMachines,
  podman,
  startMachine,
  volumeExists,
  volumesWithOwner,
} from './podman-adapters.js'
import type { Connection } from './podman-adapters.js'
import {
  exec,
  groupAlive,
  groupMembers,
  httpStatus,
  portOpen,
  processStartTime,
  signalGroup,
  sleep,
  spawnDetached,
} from './process-adapters.js'
import {
  acquireLock,
  appendJournal,
  lockHeld,
  copyTree,
  ensureDirectory,
  exists,
  layout,
  listJsonFiles,
  readJournal,
  readJson,
  readText,
  removePath,
  rotateLog,
  stateRoot,
  tailFile,
  treeDigest,
  writeJsonAtomic,
} from './state-adapters.js'
import type { Layout } from './state-adapters.js'

export type Context = {
  readonly layout: Layout
  readonly report: (line: string) => void
  readonly signal: AbortSignal
}

export function createContext(report: (line: string) => void, signal: AbortSignal): Context {
  return { layout: layout(stateRoot()), report, signal }
}

const upstream = (message: string) => new SynError('upstream', message)
const environment = (message: string) => new SynError('environment', message)
const tool = (message: string) => new SynError('tool', message)

function checkCancelled(ctx: Context): void {
  if (ctx.signal.aborted) throw new CancelledError()
}

function output(result: { readonly stdout: string; readonly stderr: string }): string {
  return (result.stderr.trim() === '' ? result.stdout : result.stderr).trim().slice(-2000)
}

/* ---------------------------------------------------------------- checkout */

export type Checkout = { readonly worktree: string; readonly branch: string | null; readonly compose: ComposeFile }

async function resolveCheckout(input: string): Promise<Checkout> {
  let worktree: string
  try {
    worktree = await realpath(input)
  } catch {
    throw new UsageError(`${input} does not exist`)
  }
  if (
    !(await exists(join(worktree, 'podman-compose.yml'))) ||
    !(await exists(join(worktree, 'backend/pyproject.toml')))
  ) {
    throw new UsageError(
      `${worktree} is not a syntara checkout (expected podman-compose.yml and backend/pyproject.toml); pass --repo or run from a checkout`
    )
  }
  let compose: ComposeFile
  try {
    compose = ComposeFileSchema.parse(parse(await readFile(join(worktree, 'podman-compose.yml'), 'utf8')))
  } catch (error) {
    throw upstream(`podman-compose.yml could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  const branch = await exec(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktree, timeoutMs: 10_000 })
  return { worktree, branch: branch.ok ? branch.stdout.trim() : null, compose }
}

function service(checkout: Checkout, name: string): ComposeService {
  const found = checkout.compose.services[name]
  if (found === undefined) throw upstream(`upstream podman-compose.yml has no ${name} service`)
  return found
}

/* ----------------------------------------------------------------- records */

const recordPath = (ctx: Context, id: string) => join(ctx.layout.instances, `${id}.json`)

async function loadRecord(ctx: Context, id: string): Promise<InstanceRecord | null> {
  const path = recordPath(ctx, id)
  const read = await readJson(path)
  if (read.kind === 'missing') return null
  if (read.kind === 'invalid')
    throw tool(`instance record ${path} is unreadable (${read.error}); inspect it before removing it`)
  const parsed = InstanceRecordSchema.safeParse(read.value)
  if (!parsed.success)
    throw tool(`instance record ${path} is invalid (${parsed.error.message}); inspect it before removing it`)
  return parsed.data
}

async function allRecords(ctx: Context): Promise<{ readonly records: InstanceRecord[]; readonly invalid: string[] }> {
  const records: InstanceRecord[] = []
  const invalid: string[] = []
  for (const path of await listJsonFiles(ctx.layout.instances)) {
    const read = await readJson(path)
    const parsed = read.kind === 'ok' ? InstanceRecordSchema.safeParse(read.value) : null
    if (parsed?.success === true) records.push(parsed.data)
    else invalid.push(path)
  }
  return { records: records.sort((a, b) => a.slot - b.slot), invalid }
}

async function saveRecord(ctx: Context, record: InstanceRecord): Promise<InstanceRecord> {
  const next = InstanceRecordSchema.parse({ ...record, updatedAt: new Date().toISOString() })
  await writeJsonAtomic(recordPath(ctx, record.id), next)
  return next
}

async function currentGeneration(ctx: Context, id: string): Promise<number> {
  const read = await readJson(join(ctx.layout.generations, `${id}.json`))
  if (read.kind === 'missing') return 0
  const parsed = read.kind === 'ok' ? GenerationSchema.safeParse(read.value) : null
  if (parsed?.success !== true) throw tool(`generation file for ${id} is invalid`)
  return parsed.data.generation
}

async function advanceGeneration(ctx: Context, id: string, generation: number): Promise<void> {
  await writeJsonAtomic(join(ctx.layout.generations, `${id}.json`), { generation: generation + 1 })
}

/** Choose an instance by --instance (id prefix or branch) or by the checkout path. */
export async function selectRecord(
  ctx: Context,
  selector: { readonly repo: string; readonly instance: string | null }
): Promise<InstanceRecord> {
  if (selector.instance !== null) {
    const wanted = selector.instance
    const { records } = await allRecords(ctx)
    const matches = records.filter((record) => record.id.startsWith(wanted) || record.branch === wanted)
    if (matches.length === 1 && matches[0] !== undefined) return matches[0]
    if (matches.length === 0) throw new UsageError(`no instance matches ${wanted}; see syn status`)
    throw new UsageError(
      `${wanted} matches ${String(matches.length)} instances (${matches.map((record) => record.id).join(', ')}); use an id`
    )
  }
  let worktree: string
  try {
    worktree = await realpath(selector.repo)
  } catch {
    throw new UsageError(`${selector.repo} does not exist`)
  }
  const record = await loadRecord(ctx, instanceId(worktree))
  if (record === null) throw new UsageError(`no instance for ${worktree}; start one with: syn start`)
  return record
}

/* ----------------------------------------------------------- locks/journal */

async function withLock<T>(ctx: Context, lock: LockName, timeoutMs: number, body: () => Promise<T>): Promise<T> {
  const port = lockPort(lock)
  const release = await acquireLock(port, { timeoutMs, signal: ctx.signal })
  if (release === null) {
    checkCancelled(ctx)
    throw environment(
      `another syn operation holds the ${lockLabel(lock)} lock, 127.0.0.1:${String(port)} (waited ${String(timeoutMs / 1000)}s)`
    )
  }
  try {
    return await body()
  } finally {
    await release()
  }
}

/** Run one lifecycle operation and append its attributed outcome to the journal. */
export async function track<T>(
  ctx: Context,
  operation: Operation,
  instance: string | null,
  body: () => Promise<T>
): Promise<T> {
  const started = Date.now()
  const record = async (event: Omit<JournalEvent, 'at' | 'operation' | 'instance' | 'durationMs'>) => {
    await appendJournal(ctx.layout.journal, {
      at: new Date().toISOString(),
      operation,
      instance,
      durationMs: Date.now() - started,
      ...event,
    })
  }
  try {
    const result = await body()
    await record({ outcome: 'ok', category: null, detail: null })
    return result
  } catch (error) {
    if (error instanceof UsageError) throw error
    if (error instanceof CancelledError || ctx.signal.aborted)
      await record({ outcome: 'cancelled', category: null, detail: null })
    else
      await record({
        outcome: 'failed',
        category: error instanceof SynError ? error.category : 'tool',
        detail: (error instanceof Error ? error.message : String(error)).slice(0, 4000),
      })
    throw error
  }
}

/* --------------------------------------------------------------- processes */

function processList(record: Pick<InstanceRecord, 'processes'>): [ProcessName, ProcessRecord][] {
  return ProcessNameSchema.options.flatMap((name) => {
    const entry = record.processes[name]
    if (entry === undefined) return []
    const pair: [ProcessName, ProcessRecord] = [name, entry]
    return [pair]
  })
}

/** True only when the PID is alive and is the same process syn started (start time matches). */
async function owned(entry: ProcessRecord): Promise<boolean> {
  const started = await processStartTime(entry.pid)
  return started !== null && started === entry.startedAt
}

/**
 * The process group syn started still has members. Either the leader is alive with its
 * recorded start time, or the leader has exited and its group lives on: a PID cannot be
 * reused as a new group ID while the original group exists, so that group is still ours.
 */
async function groupOwned(entry: ProcessRecord): Promise<boolean> {
  const started = await processStartTime(entry.pid)
  if (started !== null) return started === entry.startedAt
  return groupAlive(entry.pid)
}

async function anyGroupOwned(record: Pick<InstanceRecord, 'processes'>): Promise<boolean> {
  for (const [, entry] of processList(record)) if (await groupOwned(entry)) return true
  return false
}

/** Stop every owned process group and verify each is gone. Unowned or vanished PIDs are left alone. */
async function stopProcesses(record: Pick<InstanceRecord, 'processes'>): Promise<void> {
  const targets: ProcessRecord[] = []
  for (const [, entry] of processList(record)) if (await groupOwned(entry)) targets.push(entry)
  for (const entry of targets) signalGroup(entry.pid, 'SIGTERM')
  const graceUntil = Date.now() + 15_000
  while (Date.now() < graceUntil && targets.some((entry) => groupAlive(entry.pid))) await sleep(250)
  for (const entry of targets) if (groupAlive(entry.pid)) signalGroup(entry.pid, 'SIGKILL')
  const killUntil = Date.now() + 5_000
  while (Date.now() < killUntil && targets.some((entry) => groupAlive(entry.pid))) await sleep(100)
  const survivors = targets.filter((entry) => groupAlive(entry.pid))
  if (survivors.length > 0)
    throw tool(`process groups survived SIGKILL: ${survivors.map((entry) => entry.pid).join(', ')}`)
}

function hostEnvironment(extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !entry[0].startsWith('APP_') && entry[0] !== 'VIRTUAL_ENV' && entry[0] !== 'PORT'
    )
  )
  return { ...inherited, PATH: `${dirname(process.execPath)}:${process.env['PATH'] ?? ''}`, ...extra }
}

async function launch(
  ctx: Context,
  record: InstanceRecord,
  name: ProcessName,
  command: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>
): Promise<InstanceRecord> {
  checkCancelled(ctx)
  const directory = join(ctx.layout.logs, record.id)
  await ensureDirectory(directory)
  const log = join(directory, `${name}.log`)
  await rotateLog(log)
  const spawned = spawnDetached(command, { cwd, env: hostEnvironment(env), log })
  if ('error' in spawned) throw environment(`${name}: ${spawned.error}`)
  const startedAt = await processStartTime(spawned.pid)
  if (startedAt === null) throw upstream(`${name} exited immediately:\n${await tailFile(log, 40)}`)
  return saveRecord(ctx, {
    ...record,
    processes: { ...record.processes, [name]: { pid: spawned.pid, startedAt, log } },
  })
}

/** Poll until `probe` passes. Any launched process exiting first is an immediate failure with its log. */
async function waitFor(
  ctx: Context,
  record: InstanceRecord,
  label: ProcessName,
  deadlineMs: number,
  probe: () => Promise<boolean>
): Promise<void> {
  const until = Date.now() + deadlineMs
  while (Date.now() < until) {
    checkCancelled(ctx)
    if (await probe()) return
    for (const [name, entry] of processList(record)) {
      if (!groupAlive(entry.pid))
        throw upstream(`${name} exited while waiting for ${label}:\n${await tailFile(entry.log, 40)}`)
    }
    await sleep(1_000, ctx.signal)
  }
  const entry = record.processes[label]
  throw upstream(
    `${label} was not ready within ${String(deadlineMs / 1000)}s${entry === undefined ? '' : `:\n${await tailFile(entry.log, 40)}`}`
  )
}

/* ------------------------------------------------------------------ podman */

/** Use SYN_PODMAN_MACHINE, else the running machine, else the default one. Only one applehv VM can run at a time. */
async function selectConnection(ctx: Context): Promise<string> {
  const wanted = process.env['SYN_PODMAN_MACHINE']
  const machines = await listMachines()
  if (typeof machines === 'string') throw environment(machines)
  const running = machines.find((machine) => machine.Running)
  const target: MachineInfo | undefined =
    wanted === undefined
      ? (running ?? machines.find((machine) => machine.Default) ?? machines[0])
      : machines.find((machine) => machine.Name === wanted)
  if (target === undefined)
    throw environment(
      wanted === undefined
        ? 'no Podman machine exists; create one with: podman machine init'
        : `no Podman machine named ${wanted}`
    )
  if (!target.Running) {
    if (running !== undefined)
      throw environment(
        `Podman machine ${running.Name} is running and only one can run at a time; stop it or set SYN_PODMAN_MACHINE=${running.Name}`
      )
    ctx.report(`podman: starting machine ${target.Name}`)
    const started = await startMachine(target.Name, ctx.signal)
    checkCancelled(ctx)
    if (!started.ok) throw environment(`podman machine start ${target.Name} failed: ${output(started)}`)
  }
  const info = await podman(target.Name, ['info', '--format', '{{.Version.Version}}'], {
    timeoutMs: 30_000,
    signal: ctx.signal,
  })
  checkCancelled(ctx)
  if (!info.ok) throw environment(`Podman machine ${target.Name} is not answering: ${output(info)}`)
  return target.Name
}

/** The running machine, without starting one. Null when none runs. */
async function runningConnection(): Promise<string | null> {
  const machines = await listMachines()
  if (typeof machines === 'string') return null
  return machines.find((machine) => machine.Running)?.Name ?? null
}

async function waitHealthy(ctx: Context, connection: Connection, name: string, deadlineMs: number): Promise<void> {
  const until = Date.now() + deadlineMs
  let last = ''
  while (Date.now() < until) {
    checkCancelled(ctx)
    const result = await podman(connection, ['healthcheck', 'run', name], { timeoutMs: 30_000, signal: ctx.signal })
    if (result.ok) return
    last = output(result)
    const state = await inspectContainer(connection, name)
    if (state?.running !== true) {
      const logs = await podman(connection, ['logs', '--tail', '40', name], { timeoutMs: 30_000 })
      throw environment(`${name} stopped while starting:\n${output(logs)}`)
    }
    await sleep(2_000, ctx.signal)
  }
  throw environment(`${name} was not healthy within ${String(deadlineMs / 1000)}s: ${last}`)
}

async function runContainer(
  ctx: Context,
  connection: Connection,
  plan: { readonly args: readonly string[] },
  name: string
): Promise<void> {
  if (connection === null) throw tool(`cannot create Podman container ${name} without a connection`)
  const ownerLabel = plan.args.findIndex((argument) => argument === '--label')
  const owner = ownerLabel >= 0 ? plan.args[ownerLabel + 1]?.split('=')[1] : undefined
  if (owner === undefined) throw tool(`cannot determine the owner for ${name}`)
  await removeOwnedContainer(connection, name, owner)
  const run = await podman(connection, plan.args, { timeoutMs: 900_000, signal: ctx.signal })
  checkCancelled(ctx)
  if (!run.ok) throw environment(`podman run ${name} failed: ${output(run)}`)
  if (plan.args.includes('--health-cmd')) await waitHealthy(ctx, connection, name, 240_000)
}

async function removeOwnedContainer(connection: string, name: string, owner: string | null): Promise<void> {
  const exists = await containerExists(connection, name)
  if (typeof exists === 'string') throw environment(`cannot verify ${name}: ${exists}`)
  if (!exists) return
  const current = await inspectContainer(connection, name)
  if (current === null || current.id === null)
    throw environment(`cannot verify ownership of existing container ${name}; it was left untouched`)
  const actualOwner = current.labels[OWNER_LABEL]
  const isSynOwner = actualOwner === 'shared' || /^[0-9a-f]{10}$/.test(actualOwner ?? '')
  if (owner === null ? !isSynOwner : actualOwner !== owner)
    throw environment(`container ${name} is not owned by this Syn resource; it was left untouched`)
  const removed = await podman(connection, ['rm', '-f', '--ignore', current.id], { timeoutMs: 60_000 })
  if (!removed.ok) throw environment(`removing ${name} failed: ${output(removed)}`)
}

async function ensureNamedVolumes(connection: string, plan: { readonly args: readonly string[] }): Promise<void> {
  for (let index = 0; index < plan.args.length; index += 1) {
    if (plan.args[index] !== '-v') continue
    const mount = plan.args[index + 1]
    const name = mount?.split(':', 1)[0]
    if (name === undefined || name === '' || name.startsWith('/')) continue
    const exists = await volumeExists(connection, name)
    if (typeof exists === 'string') throw environment(`cannot verify shared volume ${name}: ${exists}`)
    if (!exists) {
      const created = await podman(connection, ['volume', 'create', '--label', `${OWNER_LABEL}=shared`, name], {
        timeoutMs: 30_000,
      })
      if (!created.ok) throw environment(`creating shared volume ${name} failed: ${output(created)}`)
    }
    const volume = await inspectVolume(connection, name)
    if (volume === null) throw environment(`cannot verify shared volume ${name}; it was left untouched`)
    const owner = volume.labels[OWNER_LABEL]
    if (owner !== undefined && owner !== 'shared')
      throw environment(`shared volume ${name} belongs to another owner; it was left untouched`)
  }
}

/** Start the shared containers once and reuse them. A drifted definition is recreated only when no other instance uses it. */
async function ensureShared(
  ctx: Context,
  connection: string,
  checkout: Checkout,
  options: StartOptions,
  self: string
): Promise<void> {
  const shared = ctx.layout.shared
  if (!(await exists(join(shared, 'certs/ca.pem')))) {
    ctx.report('shared: adopting TLS certificates from this checkout')
    await copyTree(join(checkout.worktree, 'backend/.secrets/certs'), join(shared, 'certs'))
  }
  const temporalConfig = join(checkout.worktree, 'backend/containers/temporal-server')
  const temporalDigest = await treeDigest(temporalConfig)
  const networkExists = await podman(connection, ['network', 'exists', SHARED_NETWORK], { timeoutMs: 30_000 })
  if (!networkExists.ok && networkExists.code !== 1)
    throw environment(`checking shared network failed: ${output(networkExists)}`)
  if (networkExists.ok) {
    const network = await inspectNetwork(connection, SHARED_NETWORK)
    if (network?.labels[OWNER_LABEL] !== 'shared')
      throw environment(`network ${SHARED_NETWORK} is not verified as Syn-owned; it was left untouched`)
  } else {
    const created = await podman(
      connection,
      ['network', 'create', '--label', `${OWNER_LABEL}=shared`, SHARED_NETWORK],
      { timeoutMs: 60_000 }
    )
    if (!created.ok) throw environment(`podman network create failed: ${output(created)}`)
  }
  const names: readonly string[] = options.mcp
    ? [...CORE_SHARED_SERVICES, ...MCP_SHARED_SERVICES]
    : CORE_SHARED_SERVICES
  for (const name of names) {
    checkCancelled(ctx)
    const definition = service(checkout, name)
    const container = `${SHARED_PREFIX}${name}`
    const plan = containerPlan({
      name: container,
      service: definition,
      network: SHARED_NETWORK,
      alias: name,
      variables: SHARED_VARIABLES,
      sharedDirectory: shared,
      owner: 'shared',
      ...(name === 'temporal' ? { extraSpec: temporalDigest } : {}),
    })
    if (plan.kind === 'error') throw upstream(plan.message)
    const state = await inspectContainer(connection, container)
    if (state !== null && state.labels[OWNER_LABEL] !== 'shared')
      throw environment(`container ${container} is not verified as Syn-owned; it was left untouched`)
    if (state?.running === true) {
      if (state.labels[SPEC_LABEL] === plan.spec) continue
      // Users: a start in progress (it holds its instance lock) or a running instance with a live process group.
      const users: InstanceRecord[] = []
      const selfLock = lockPort({ kind: 'instance', id: self })
      for (const record of (await allRecords(ctx)).records) {
        // A lock port is a hash and can collide with this start's own lock.
        if (record.id === self || record.mode !== 'full') continue
        const port = lockPort({ kind: 'instance', id: record.id })
        // A 'starting' record left by a killed start holds no lock and no processes, so it does not count.
        // A colliding lock port belongs to this start, so it cannot prove another start is active.
        const starting = record.state === 'starting' && port !== selfLock && (await lockHeld(port))
        if (starting || ((record.state === 'running' || record.state === 'starting') && (await anyGroupOwned(record))))
          users.push(record)
      }
      if (users.length > 0) {
        ctx.report(
          `shared: ${container} differs from this checkout's Compose definition; keeping it for ${String(users.length)} running instance(s)`
        )
        continue
      }
      ctx.report(`shared: recreating ${container} (Compose definition changed)`)
    } else {
      ctx.report(`shared: starting ${container}`)
    }
    const build = buildPlan(definition, checkout.worktree)
    if (build !== null && !(await imageExists(connection, plan.image))) {
      ctx.report(`shared: building ${plan.image}`)
      const built = await podman(connection, ['build', '-t', plan.image, '-f', build.file, build.context], {
        timeoutMs: 1_800_000,
        signal: ctx.signal,
      })
      checkCancelled(ctx)
      if (!built.ok) throw upstream(`building ${plan.image} failed: ${output(built)}`)
    }
    if (name === 'temporal') {
      // Replace the bind-mounted config only when this container is being (re)created.
      await removePath(join(shared, 'temporal-server'))
      await copyTree(temporalConfig, join(shared, 'temporal-server'))
      await removeOwnedContainer(connection, container, 'shared')
      await clearTemporalMembership(connection)
    }
    await ensureNamedVolumes(connection, plan)
    await runContainer(ctx, connection, plan, container)
    if (name === 'temporal') await waitStable(ctx, connection, container, 60_000)
  }
}

/**
 * Temporal records cluster members in its persistent database. A replacement node tries
 * to join the removed node's address, exhausts ringpop's 30s join budget and exits after
 * already passing its health check. There is only ever one shared node, and the old one
 * has been removed, so every recorded member is stale.
 */
async function clearTemporalMembership(connection: Connection): Promise<void> {
  const exists = await podman(
    connection,
    [
      'exec',
      `${SHARED_PREFIX}database`,
      'psql',
      '-d',
      'postgres',
      '-tAc',
      "SELECT 1 FROM pg_database WHERE datname = 'temporal'",
    ],
    { timeoutMs: 60_000 }
  )
  if (!exists.ok) throw environment(`querying the shared database failed: ${output(exists)}`)
  if (exists.stdout.trim() !== '1') return
  const cleared = await podman(
    connection,
    [
      'exec',
      `${SHARED_PREFIX}database`,
      'psql',
      '-v',
      'ON_ERROR_STOP=1',
      '-d',
      'temporal',
      '-tAc',
      'DELETE FROM cluster_membership',
    ],
    { timeoutMs: 60_000 }
  )
  if (!cleared.ok && !output(cleared).includes('does not exist'))
    throw environment(`clearing Temporal cluster membership failed: ${output(cleared)}`)
}

/** A health check can pass before a service fails its own startup; require it to stay running and healthy. */
async function waitStable(ctx: Context, connection: Connection, name: string, durationMs: number): Promise<void> {
  ctx.report(`shared: confirming ${name} stays healthy for ${String(durationMs / 1000)}s`)
  const until = Date.now() + durationMs
  while (Date.now() < until) {
    checkCancelled(ctx)
    await sleep(5_000, ctx.signal)
    const state = await inspectContainer(connection, name)
    if (state?.running !== true) {
      const logs = await podman(connection, ['logs', '--tail', '40', name], { timeoutMs: 30_000 })
      throw environment(`${name} exited after passing its health check:\n${output(logs)}`)
    }
  }
  const health = await podman(connection, ['healthcheck', 'run', name], { timeoutMs: 30_000 })
  if (!health.ok) throw environment(`${name} is running but no longer healthy: ${output(health)}`)
}

async function psql(connection: Connection, sql: string) {
  return podman(
    connection,
    ['exec', `${SHARED_PREFIX}database`, 'psql', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-tAc', sql],
    { timeoutMs: 60_000 }
  )
}

async function ensureDatabase(connection: Connection, checkout: Checkout, database: string): Promise<void> {
  const present = await psql(connection, `SELECT 1 FROM pg_database WHERE datname = '${database}'`)
  if (!present.ok) throw environment(`querying the shared database failed: ${output(present)}`)
  if (present.stdout.trim() === '1') return
  const owner = composeValue(service(checkout, 'database'), 'POSTGRESQL_USER') ?? 'admin'
  const created = await psql(connection, `CREATE DATABASE "${database}" OWNER "${owner}"`)
  if (!created.ok && !output(created).includes('already exists'))
    throw environment(`creating database ${database} failed: ${output(created)}`)
}

function tctl(namespace: string, args: readonly string[]): string[] {
  return ['exec', `${SHARED_PREFIX}temporal`, 'tctl', '--address', 'temporal:7233', '--namespace', namespace, ...args]
}

async function ensureNamespace(ctx: Context, connection: Connection, namespace: string): Promise<void> {
  if ((await podman(connection, tctl(namespace, ['namespace', 'describe']), { timeoutMs: 60_000 })).ok) return
  const registered = await podman(connection, tctl(namespace, ['namespace', 'register', '--retention', '1']), {
    timeoutMs: 60_000,
  })
  if (!registered.ok && !output(registered).toLowerCase().includes('already'))
    throw environment(`registering Temporal namespace ${namespace} failed: ${output(registered)}`)
  for (let attempt = 0; attempt < 30; attempt += 1) {
    checkCancelled(ctx)
    if ((await podman(connection, tctl(namespace, ['namespace', 'describe']), { timeoutMs: 30_000 })).ok) return
    await sleep(1_000, ctx.signal)
  }
  throw environment(`Temporal namespace ${namespace} was registered but never became visible`)
}

async function ensureRedis(
  ctx: Context,
  connection: Connection,
  checkout: Checkout,
  record: InstanceRecord
): Promise<void> {
  const plan = containerPlan({
    name: record.names.redis,
    service: service(checkout, 'redis'),
    network: SHARED_NETWORK,
    alias: null,
    variables: new Map([['APP_CACHE_PORT', String(record.ports.redis)]]),
    sharedDirectory: ctx.layout.shared,
    owner: record.id,
  })
  if (plan.kind === 'error') throw upstream(plan.message)
  await runContainer(ctx, connection, plan, record.names.redis)
}

async function workerPolling(
  connection: Connection,
  namespace: string,
  queue: string,
  entry: ProcessRecord | undefined
): Promise<boolean> {
  if (entry === undefined) return false
  const temporal = await inspectContainer(connection, `${SHARED_PREFIX}temporal`)
  if (temporal?.running !== true) {
    const logs = await podman(connection, ['logs', '--tail', '40', `${SHARED_PREFIX}temporal`], { timeoutMs: 30_000 })
    throw environment(`shared Temporal stopped while workers were connecting:\n${output(logs)}`)
  }
  const described = await podman(connection, tctl(namespace, ['taskqueue', 'describe', '--taskqueue', queue]), {
    timeoutMs: 30_000,
  })
  if (!described.ok) return false
  const pollers = pollerPids(described.stdout)
  return (await groupMembers(entry.pid)).some((pid) => pollers.has(pid))
}

/* ------------------------------------------------------------ preparation */

async function prepareBackend(ctx: Context, checkout: Checkout): Promise<void> {
  const backend = join(checkout.worktree, 'backend')
  ctx.report('backend: uv sync --frozen')
  const synced = await exec(['uv', 'sync', '--frozen'], { cwd: backend, timeoutMs: 900_000, signal: ctx.signal })
  checkCancelled(ctx)
  if (!synced.ok) throw environment(`uv sync --frozen failed: ${output(synced)}`)
  const magic = await exec(['uv', 'run', '--no-sync', 'python', '-c', 'import magic'], {
    cwd: backend,
    timeoutMs: 60_000,
    signal: ctx.signal,
  })
  if (!magic.ok) throw environment('the API needs libmagic on the host; install it with: brew install libmagic')
  const secrets = await exec(['make', '_ensure-secrets', '_ensure-certs'], {
    cwd: backend,
    timeoutMs: 300_000,
    signal: ctx.signal,
  })
  checkCancelled(ctx)
  if (!secrets.ok) throw upstream(`make _ensure-secrets _ensure-certs failed: ${output(secrets)}`)
}

async function prepareFrontend(ctx: Context, checkout: Checkout): Promise<void> {
  const frontend = join(checkout.worktree, 'frontend')
  ctx.report('frontend: npm ci')
  const installedNow = await exec(['npm', 'ci', '--no-audit', '--no-fund'], {
    cwd: frontend,
    env: hostEnvironment({}),
    timeoutMs: 900_000,
    signal: ctx.signal,
  })
  checkCancelled(ctx)
  if (!installedNow.ok) throw environment(`npm ci failed: ${output(installedNow)}`)
}

/* ------------------------------------------------------------------- start */

export type StartRequest = {
  readonly mode: Mode | null
  readonly storybook: boolean | null
  readonly mcp: boolean | null
}

function modePorts(record: Pick<InstanceRecord, 'mode' | 'options' | 'ports'>): number[] {
  const ports =
    record.mode === 'full'
      ? [record.ports.api, record.ports.ui, record.ports.redis]
      : [record.ports.mock, record.ports.ui]
  return record.options.storybook ? [...ports, record.ports.storybook] : ports
}

/** Reserve a slot (reusing the previous one) whose ports nothing else is listening on. Caller holds the shared lock. */
async function reserve(
  ctx: Context,
  checkout: Checkout,
  id: string,
  previous: InstanceRecord | null,
  mode: Mode,
  options: StartOptions,
  connection: string | null
): Promise<InstanceRecord> {
  const generation = await currentGeneration(ctx, id)
  const names = instanceNames(id, generation)
  const previousDatabases =
    previous?.databaseResources ??
    (previous?.mode === 'full' && previous.connection !== null
      ? [{ connection: previous.connection, name: previous.names.database }]
      : [])
  const databaseResources =
    mode === 'full' && connection !== null
      ? [
          ...previousDatabases.filter(
            (resource) => !(resource.connection === connection && resource.name === names.database)
          ),
          { connection, name: names.database },
        ]
      : previousDatabases
  const base = {
    schemaVersion: 2 as const,
    id,
    branch: checkout.branch,
    worktree: checkout.worktree,
    mode,
    options,
    generation,
    names,
    connection,
    redisConnection: mode === 'full' ? connection : (previous?.redisConnection ?? previous?.connection ?? null),
    databaseResources,
    state: 'starting' as const,
    processes: {},
    updatedAt: new Date().toISOString(),
    lastError: null,
  }
  if (previous !== null) {
    const record = { ...base, slot: previous.slot, ports: slotPorts(previous.slot) }
    const busy: number[] = []
    for (const port of modePorts(record)) if (await portOpen(port)) busy.push(port)
    if (busy.length > 0)
      throw environment(`port(s) ${busy.join(', ')} for instance ${id} are in use by another process`)
    return saveRecord(ctx, record)
  }
  const used = new Set((await allRecords(ctx)).records.map((record) => record.slot))
  for (;;) {
    const slot = firstFreeSlot(used)
    if (slot === null) throw environment('all instance slots are taken; run syn prune')
    const record = { ...base, slot, ports: slotPorts(slot) }
    const busy = await Promise.all(Object.values(record.ports).map(portOpen))
    if (!busy.some(Boolean)) return saveRecord(ctx, record)
    used.add(slot)
  }
}

async function launchFull(
  ctx: Context,
  checkout: Checkout,
  start: InstanceRecord,
  connection: string
): Promise<InstanceRecord> {
  const backend = join(checkout.worktree, 'backend')
  const auditDirectory = join(ctx.layout.audit, start.id)
  await ensureDirectory(auditDirectory)
  ctx.report(
    `instance ${start.id}: database ${start.names.database}, namespace ${start.names.namespace}, bucket ${start.names.bucket}`
  )
  await ensureDatabase(connection, checkout, start.names.database)
  await ensureNamespace(ctx, connection, start.names.namespace)
  await ensureRedis(ctx, connection, checkout, start)
  const secrets = { worktreeSecrets: join(backend, '.secrets'), sharedCerts: join(ctx.layout.shared, 'certs') }
  const ca = readFileSync(join(secrets.sharedCerts, 'ca.pem'))
  const environmentFor = (role: HostRole, current: InstanceRecord) =>
    processEnvironment({
      worktree: checkout.worktree,
      service: service(checkout, HOST_SERVICES[role]),
      role,
      ports: current.ports,
      names: current.names,
      secrets,
      auditDirectory,
      mcp: current.options.mcp,
    })
  const commandFor = (role: HostRole) => {
    const command = hostCommand(service(checkout, HOST_SERVICES[role]))
    if (command === null) throw upstream(`upstream ${HOST_SERVICES[role]} service has no command`)
    return command
  }

  ctx.report(`api: migrating, seeding and serving on https://localhost:${String(start.ports.api)}`)
  const api = await launch(ctx, start, 'api', commandFor('api'), backend, environmentFor('api', start))
  await waitFor(
    ctx,
    api,
    'api',
    420_000,
    async () => (await httpStatus(`https://localhost:${String(api.ports.api)}/healthz/ready`, 5_000, ca)) === 200
  )

  const queues: Record<'worker' | 'background-worker', string> = {
    worker: composeValue(service(checkout, HOST_SERVICES.worker), 'APP_TASK_QUEUE') ?? '',
    'background-worker':
      composeValue(service(checkout, HOST_SERVICES['background-worker']), 'APP_BACKGROUND_TASK_QUEUE') ?? '',
  }
  if (queues.worker === '') throw upstream(`cannot determine the task queue for ${HOST_SERVICES.worker}`)
  ctx.report(`worker: polling ${queues.worker}`)
  const worker = await launch(ctx, api, 'worker', commandFor('worker'), backend, environmentFor('worker', api))
  if (queues['background-worker'] === '')
    throw upstream(`cannot determine the task queue for ${HOST_SERVICES['background-worker']}`)
  ctx.report(`background-worker: polling ${queues['background-worker']}`)
  const backgroundWorker = await launch(
    ctx,
    worker,
    'background-worker',
    commandFor('background-worker'),
    backend,
    environmentFor('background-worker', worker)
  )
  for (const [role, current] of [
    ['worker', worker],
    ['background-worker', backgroundWorker],
  ] as const) {
    await waitFor(ctx, current, role, 180_000, () =>
      workerPolling(connection, current.names.namespace, queues[role], current.processes[role])
    )
  }
  return launchFrontend(ctx, checkout, backgroundWorker, `https://localhost:${String(backgroundWorker.ports.api)}`)
}

async function launchMock(ctx: Context, checkout: Checkout, start: InstanceRecord): Promise<InstanceRecord> {
  ctx.report(`mock: serving the mock API on http://localhost:${String(start.ports.mock)}`)
  const record = await launch(
    ctx,
    start,
    'mock',
    ['npm', 'run', 'start'],
    join(checkout.worktree, 'frontend/packages/syntara-mock-api'),
    { PORT: String(start.ports.mock) }
  )
  await waitFor(ctx, record, 'mock', 120_000, () => portOpen(record.ports.mock))
  return launchFrontend(ctx, checkout, record, `http://localhost:${String(record.ports.mock)}`)
}

async function launchFrontend(
  ctx: Context,
  checkout: Checkout,
  start: InstanceRecord,
  apiUrl: string
): Promise<InstanceRecord> {
  const ui = join(checkout.worktree, 'frontend/packages/syntara-ui')
  const bin = join(checkout.worktree, 'frontend/node_modules/.bin')
  ctx.report(`ui: http://localhost:${String(start.ports.ui)}`)
  const uiRecord = await launch(
    ctx,
    start,
    'ui',
    [join(bin, 'vite'), '--port', String(start.ports.ui), '--strictPort', '--host', '127.0.0.1'],
    ui,
    { VITE_API_URL: apiUrl, BROWSER: 'none' }
  )
  await waitFor(
    ctx,
    uiRecord,
    'ui',
    180_000,
    async () => (await httpStatus(`http://127.0.0.1:${String(uiRecord.ports.ui)}/`)) === 200
  )
  if (!uiRecord.options.storybook) return uiRecord
  ctx.report(`storybook: http://localhost:${String(uiRecord.ports.storybook)}`)
  const storybook = await launch(
    ctx,
    uiRecord,
    'storybook',
    [
      join(bin, 'storybook'),
      'dev',
      '-p',
      String(uiRecord.ports.storybook),
      '--exact-port',
      '--ci',
      '--disable-telemetry',
    ],
    ui,
    { BROWSER: 'none' }
  )
  await waitFor(
    ctx,
    storybook,
    'storybook',
    300_000,
    async () => (await httpStatus(`http://127.0.0.1:${String(storybook.ports.storybook)}/`)) === 200
  )
  return storybook
}

/** Remove an instance's Redis using the connection it was created on.
 *
 * A different (or no) running machine is not equivalent to a successful
 * removal: the resource is still owned by this instance and must remain in
 * the record for a later cleanup attempt.
 */
/** True when the record's Podman machine is currently running and can reach its Redis container. */
async function recordedConnectionRunning(record: InstanceRecord, connection = record.connection): Promise<boolean> {
  if (connection === null) return false
  const machines = await listMachines()
  if (typeof machines === 'string') return false
  return machines.some((machine) => machine.Running && machine.Name === connection)
}

async function removeRedis(record: InstanceRecord): Promise<void> {
  const connection = record.redisConnection ?? record.connection
  if (connection === null) {
    if (record.mode === 'mock') return
    throw environment(`cannot remove ${record.names.redis}: missing Podman connection; resource retained`)
  }
  const machines = await listMachines()
  if (typeof machines === 'string')
    throw environment(`cannot remove ${record.names.redis}: ${machines}; resource retained`)
  const running = machines.find((machine) => machine.Running)?.Name ?? null
  if (running !== connection) {
    throw environment(
      `cannot remove ${record.names.redis}: recorded Podman connection ${connection} is unavailable (running: ${running ?? 'none'}); resource retained`
    )
  }
  await removeOwnedContainer(connection, record.names.redis, record.id)
}

/** Mark a failed start. Process groups that could not be stopped stay recorded so stop/destroy can still reach them. */
async function recordFailure(ctx: Context, id: string, error: unknown): Promise<void> {
  const latest = await loadRecord(ctx, id).catch(() => null)
  if (latest === null) return
  let message = error instanceof Error ? error.message : String(error)
  let processes: InstanceRecord['processes'] = {}
  try {
    await stopProcesses(latest)
  } catch (stopError) {
    processes = latest.processes
    message += `\ncleanup: ${stopError instanceof Error ? stopError.message : String(stopError)}`
  }
  try {
    await removeRedis(latest)
  } catch (redisError) {
    message += `\ncleanup: ${redisError instanceof Error ? redisError.message : String(redisError)}`
  }
  await saveRecord(ctx, { ...latest, state: 'failed', processes, lastError: message.slice(0, 2000) })
}

/** Start (or restart) the instance for a checkout. Returns only when every process is verified ready. */
export async function startInstance(ctx: Context, repo: string, request: StartRequest): Promise<InstanceRecord> {
  const checkout = await resolveCheckout(repo)
  const id = instanceId(checkout.worktree)
  return withLock(ctx, { kind: 'lifecycle' }, 1_800_000, () =>
    withLock(ctx, { kind: 'instance', id }, 600_000, async () => {
      const previous = await loadRecord(ctx, id)
      const mode = request.mode ?? previous?.mode ?? 'full'
      const options: StartOptions = {
        storybook: request.storybook ?? previous?.options.storybook ?? false,
        mcp: request.mcp ?? previous?.options.mcp ?? false,
      }
      try {
        if (previous !== null) {
          await stopProcesses(previous)
          const redisConnection = previous.redisConnection ?? previous.connection
          if (await recordedConnectionRunning(previous, redisConnection)) await removeRedis(previous)
          else if (redisConnection !== null)
            ctx.report(
              `instance ${previous.id}: Podman connection ${redisConnection} is not running; Redis will be replaced when it starts`
            )
          await saveRecord(ctx, { ...previous, state: 'stopped', processes: {} })
        }
        if (mode === 'full') await prepareBackend(ctx, checkout)
        await prepareFrontend(ctx, checkout)
        const connection = mode === 'full' ? await selectConnection(ctx) : null
        if (connection !== null) await ensureShared(ctx, connection, checkout, options, id)
        const reserved = await reserve(ctx, checkout, id, previous, mode, options, connection)
        const record =
          connection === null
            ? await launchMock(ctx, checkout, reserved)
            : await launchFull(ctx, checkout, reserved, connection)
        await sleep(3_000, ctx.signal)
        checkCancelled(ctx)
        for (const [name, entry] of processList(record))
          if (!(await owned(entry)))
            throw upstream(`${name} exited right after becoming ready:\n${await tailFile(entry.log, 40)}`)
        return await saveRecord(ctx, { ...record, state: 'running', lastError: null })
      } catch (error) {
        await recordFailure(ctx, id, error)
        throw error
      }
    })
  )
}

/* -------------------------------------------------------------------- stop */

async function stopLocked(ctx: Context, id: string): Promise<InstanceRecord | null> {
  const record = await loadRecord(ctx, id)
  if (record === null) return null
  await stopProcesses(record)
  const redisConnection = record.redisConnection ?? record.connection
  if (await recordedConnectionRunning(record, redisConnection)) await removeRedis(record)
  else if (redisConnection !== null)
    ctx.report(
      `instance ${record.id}: Podman connection ${redisConnection} is not running; Redis is not running either`
    )
  return saveRecord(ctx, { ...record, state: 'stopped', processes: {} })
}

export async function stopInstance(ctx: Context, record: InstanceRecord): Promise<InstanceRecord> {
  const stopped = await withLock(ctx, { kind: 'instance', id: record.id }, 120_000, () => stopLocked(ctx, record.id))
  if (stopped === null) throw new UsageError(`instance ${record.id} no longer exists`)
  return stopped
}

/* ----------------------------------------------------------------- destroy */

export type DestroyResult = { readonly id: string; readonly databaseDropped: boolean }

/**
 * Stop and delete one instance's data. Its generation advances, so its names are never reused.
 * With onlyIfIdle, the instance is re-read under its lock and skipped (null) if any of its
 * process groups is alive, so a concurrent start or a partly crashed instance is never destroyed.
 */
export async function destroyInstance(
  ctx: Context,
  record: InstanceRecord,
  options: { readonly onlyIfIdle: boolean } = { onlyIfIdle: false }
): Promise<DestroyResult | null> {
  return withLock(ctx, { kind: 'instance', id: record.id }, 120_000, async () => {
    const latest = await loadRecord(ctx, record.id)
    if (latest === null) return null
    if (options.onlyIfIdle && (await anyGroupOwned(latest))) return null
    const current = (await stopLocked(ctx, record.id)) ?? latest
    const databases =
      current.databaseResources ??
      (current.mode === 'full' && current.connection !== null
        ? [{ connection: current.connection, name: current.names.database }]
        : [])
    for (const resource of databases) {
      const connection = resource.connection
      if (!(await recordedConnectionRunning(current, connection)))
        throw environment(
          `cannot destroy ${current.id}: recorded Podman connection ${connection} is unavailable; ${resource.name} was not dropped and instance record retained`
        )
      const database = await inspectContainer(connection, `${SHARED_PREFIX}database`)
      if (database?.running !== true)
        throw environment(
          `cannot destroy ${current.id}: shared database is not running; ${resource.name} was not dropped and instance record retained`
        )
      if (database.labels[OWNER_LABEL] !== 'shared')
        throw environment(
          `cannot destroy ${current.id}: shared database ownership could not be verified; instance record retained`
        )
      const dropped = await psql(connection, `DROP DATABASE IF EXISTS "${resource.name}" WITH (FORCE)`)
      if (!dropped.ok)
        throw environment(`dropping ${resource.name} failed: ${output(dropped)}; instance record retained`)
      const remaining = await psql(connection, `SELECT 1 FROM pg_database WHERE datname = '${resource.name}'`)
      if (!remaining.ok || remaining.stdout.trim() !== '')
        throw environment(`could not verify removal of ${resource.name}; instance record retained`)
    }
    await advanceGeneration(ctx, current.id, current.generation)
    await removePath(join(ctx.layout.audit, current.id))
    await removePath(recordPath(ctx, current.id))
    return { id: current.id, databaseDropped: databases.length > 0 }
  })
}

export type PruneResult = { readonly destroyed: readonly DestroyResult[]; readonly problems: readonly string[] }

/** Destroy every instance with no live process group, re-checked under each instance's lock. One failure does not stop the rest. */
export async function pruneInstances(ctx: Context): Promise<PruneResult> {
  const destroyed: DestroyResult[] = []
  const problems: string[] = []
  for (const record of (await allRecords(ctx)).records) {
    checkCancelled(ctx)
    try {
      const result = await destroyInstance(ctx, record, { onlyIfIdle: true })
      if (result !== null) destroyed.push(result)
    } catch (error) {
      if (error instanceof CancelledError) throw error
      problems.push(`${record.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { destroyed, problems }
}

/* -------------------------------------------------------------------- nuke */

export type NukePlan = {
  readonly instances: readonly string[]
  readonly connection: string | null
  readonly containers: readonly string[]
  readonly volumes: readonly string[]
  readonly stateDirectory: string
}

export async function nukePlan(ctx: Context): Promise<NukePlan> {
  return withLock(ctx, { kind: 'lifecycle' }, 1_800_000, async () => {
    const connection = await runningConnection()
    const containers = connection === null ? [] : await containersWithLabel(connection, OWNER_LABEL)
    if (typeof containers === 'string') throw environment(`listing Syn-owned containers failed: ${containers}`)
    const volumes = connection === null ? [] : await volumesWithOwner(connection, OWNER_LABEL, 'shared')
    if (typeof volumes === 'string') throw environment(`listing Syn-owned volumes failed: ${volumes}`)
    return {
      instances: (await allRecords(ctx)).records.map((record) => record.id),
      connection,
      containers,
      volumes,
      stateDirectory: ctx.layout.root,
    }
  })
}

/** Stop every instance and remove only verified Syn-owned resources and runtime state. */
export async function nuke(ctx: Context): Promise<readonly string[]> {
  return withLock(ctx, { kind: 'lifecycle' }, 1_800_000, async () => {
    const problems: string[] = []
    const records = (await allRecords(ctx)).records
    for (const record of records) {
      const databases =
        record.databaseResources ??
        (record.mode === 'full' && record.connection !== null
          ? [{ connection: record.connection, name: record.names.database }]
          : [])
      const redisConnection = record.redisConnection ?? record.connection
      const connections = new Set([
        ...(redisConnection === null ? [] : [redisConnection]),
        ...databases.map((resource) => resource.connection),
      ])
      for (const connection of connections) {
        if (!(await recordedConnectionRunning(record, connection)))
          problems.push(
            `${record.id}: Podman connection ${connection} is unavailable; recorded resources and state were retained`
          )
      }
    }
    for (const record of records) {
      try {
        await stopInstance(ctx, record)
      } catch (error) {
        problems.push(`${record.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const connection = await runningConnection()
    if (connection !== null) {
      const containers = await containersWithLabel(connection, OWNER_LABEL)
      if (typeof containers === 'string') problems.push(`listing Syn-owned containers failed: ${containers}`)
      else {
        for (const container of containers) {
          try {
            await removeOwnedContainer(connection, container, null)
          } catch (error) {
            problems.push(`${container}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      const volumes = await volumesWithOwner(connection, OWNER_LABEL, 'shared')
      if (typeof volumes === 'string') problems.push(`listing Syn-owned volumes failed: ${volumes}`)
      else {
        for (const volume of volumes) {
          const removed = await podman(connection, ['volume', 'rm', volume], { timeoutMs: 120_000 })
          if (!removed.ok) problems.push(`${volume}: ${output(removed)}`)
        }
      }
      const networkExists = await podman(connection, ['network', 'exists', SHARED_NETWORK], { timeoutMs: 30_000 })
      if (networkExists.ok) {
        const network = await inspectNetwork(connection, SHARED_NETWORK)
        if (network?.labels[OWNER_LABEL] !== 'shared') {
          problems.push(
            `network ${SHARED_NETWORK} exists but Syn ownership could not be verified; it was left untouched`
          )
        } else {
          const removed = await podman(connection, ['network', 'rm', SHARED_NETWORK], { timeoutMs: 60_000 })
          if (!removed.ok) problems.push(`${SHARED_NETWORK}: ${output(removed)}`)
        }
      } else if (networkExists.code !== 1) {
        problems.push(`checking ${SHARED_NETWORK} failed: ${output(networkExists)}`)
      }
      const left = await containersWithLabel(connection, OWNER_LABEL)
      if (typeof left === 'string' || left.length > 0)
        problems.push(`containers remain after removal: ${typeof left === 'string' ? left : left.join(', ')}`)
    } else {
      problems.push('no Podman machine is running, so Syn containers and volumes were not removed')
    }
    if (problems.length === 0) {
      for (const record of records) {
        try {
          await advanceGeneration(ctx, record.id, record.generation)
        } catch (error) {
          problems.push(
            `${record.id}: could not preserve its next generation: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
    if (problems.length === 0) {
      for (const path of [ctx.layout.instances, ctx.layout.shared, ctx.layout.audit]) await removePath(path)
    }
    return problems
  })
}

/* ------------------------------------------------------------------ status */

export type InstanceStatus = {
  readonly record: InstanceRecord
  readonly processes: readonly { readonly name: ProcessName; readonly pid: number; readonly alive: boolean }[]
  readonly up: boolean
}

export async function instanceStatuses(ctx: Context): Promise<InstanceStatus[]> {
  const statuses: InstanceStatus[] = []
  for (const record of (await allRecords(ctx)).records) {
    const processes = []
    for (const [name, entry] of processList(record)) processes.push({ name, pid: entry.pid, alive: await owned(entry) })
    statuses.push({
      record,
      processes,
      up: record.state === 'running' && processes.length > 0 && processes.every((entry) => entry.alive),
    })
  }
  return statuses
}

/* -------------------------------------------------------------------- logs */

export type LogSource =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'container'; readonly connection: string; readonly name: string }

export async function logSource(record: InstanceRecord, name: string): Promise<LogSource> {
  const parsed = ProcessNameSchema.safeParse(name)
  if (parsed.success) {
    const entry = record.processes[parsed.data]
    const path = entry?.log ?? join(layout(stateRoot()).logs, record.id, `${parsed.data}.log`)
    if (!(await exists(path))) throw new UsageError(`no ${name} log for instance ${record.id}`)
    return { kind: 'file', path }
  }
  const connection = await runningConnection()
  if (connection === null) throw new UsageError('no Podman machine is running')
  if (name === 'redis') return { kind: 'container', connection, name: record.names.redis }
  const shared: readonly string[] = [...CORE_SHARED_SERVICES, ...MCP_SHARED_SERVICES]
  if (shared.includes(name)) return { kind: 'container', connection, name: `${SHARED_PREFIX}${name}` }
  throw new UsageError(
    `unknown log ${name}; use one of ${[...ProcessNameSchema.options, 'redis', ...shared].join(', ')}`
  )
}

/* ---------------------------------------------------------- admin password */

export async function adminPassword(record: InstanceRecord): Promise<string> {
  const password = await readText(join(record.worktree, 'backend/.secrets/admin-password'))
  if (password === null)
    throw new UsageError(
      `no admin password at ${record.worktree}/backend/.secrets/admin-password; start the instance first`
    )
  return password.trim()
}

/** Write the checkout's stored admin password into this instance's database. */
export async function syncAdminPassword(ctx: Context, record: InstanceRecord): Promise<void> {
  if (record.mode !== 'full') throw new UsageError('mock instances have no database')
  const checkout = await resolveCheckout(record.worktree)
  const backend = join(checkout.worktree, 'backend')
  const env = processEnvironment({
    worktree: checkout.worktree,
    service: service(checkout, HOST_SERVICES.api),
    role: 'api',
    ports: record.ports,
    names: record.names,
    secrets: { worktreeSecrets: join(backend, '.secrets'), sharedCerts: join(ctx.layout.shared, 'certs') },
    auditDirectory: join(ctx.layout.audit, record.id),
    mcp: record.options.mcp,
  })
  const result = await exec(['uv', 'run', '--no-sync', 'python', 'tools/set_admin_password.py'], {
    cwd: backend,
    env: hostEnvironment(env),
    timeoutMs: 120_000,
    input: `${await adminPassword(record)}\n`,
    signal: ctx.signal,
  })
  if (!result.ok) throw upstream(`set_admin_password.py failed: ${output(result)}`)
}

/* ------------------------------------------------------------------ doctor */

export type DoctorCheck = { readonly name: string; readonly ok: boolean; readonly detail: string }

/** Read-only host diagnostics. Never starts a VM or changes state. */
export async function doctor(ctx: Context): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = []
  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number)
  const supportedNode = (nodeMajor === 22 && nodeMinor >= 13) || nodeMajor === 23 || nodeMajor === 24
  checks.push({
    name: 'node',
    ok: supportedNode,
    detail: `v${process.versions.node}${supportedNode ? '' : ' (syn requires Node >=22.13.0 <25)'}`,
  })
  for (const binary of ['uv', 'git', 'make', 'npm', 'podman'] as const) {
    const found = await exec(['/usr/bin/which', binary], { timeoutMs: 5_000 })
    checks.push({ name: binary, ok: found.ok, detail: found.ok ? found.stdout.trim() : 'not on PATH' })
  }
  const libmagic = (await exists('/opt/homebrew/lib/libmagic.dylib')) || (await exists('/usr/local/lib/libmagic.dylib'))
  checks.push({ name: 'libmagic', ok: libmagic, detail: libmagic ? 'installed' : 'missing: brew install libmagic' })
  const machines = await listMachines()
  if (typeof machines === 'string') {
    checks.push({ name: 'podman machine', ok: false, detail: machines })
  } else {
    const running = machines.filter((machine) => machine.Running)
    checks.push({
      name: 'podman machine',
      ok: running.length === 1,
      detail:
        machines
          .map((machine) => `${machine.Name}${machine.Default ? '*' : ''}=${machine.Running ? 'running' : 'stopped'}`)
          .join(' ') + (machines.length === 0 ? 'none' : ''),
    })
    const connection = running[0]?.Name
    if (connection !== undefined) {
      const remote = await exec(['podman', 'machine', 'ssh', connection, 'date', '+%s'], { timeoutMs: 20_000 })
      const skew = remote.ok ? Math.abs(Number(remote.stdout.trim()) - Math.floor(Date.now() / 1000)) : null
      checks.push({
        name: 'vm clock',
        ok: skew !== null && skew <= 30,
        detail:
          skew === null
            ? `unknown: ${output(remote)}`
            : `${String(skew)}s from host${skew > 30 ? '; restart the machine (TLS and JWT validation will fail)' : ''}`,
      })
      for (const name of [...CORE_SHARED_SERVICES, ...MCP_SHARED_SERVICES]) {
        const state = await inspectContainer(connection, `${SHARED_PREFIX}${name}`)
        checks.push({
          name: `shared ${name}`,
          ok: state?.running === true || MCP_SHARED_SERVICES.some((optional) => optional === name),
          detail:
            state === null
              ? 'absent'
              : state.running
                ? `running (spec ${state.labels[SPEC_LABEL] ?? 'unlabelled'})`
                : 'stopped',
        })
      }
    }
  }
  const { invalid } = await allRecords(ctx)
  checks.push({
    name: 'instance records',
    ok: invalid.length === 0,
    detail: invalid.length === 0 ? 'valid' : `invalid: ${invalid.join(', ')}`,
  })
  const journal = await readJournal(ctx.layout.journal)
  checks.push({
    name: 'journal',
    ok: journal.invalid === 0,
    detail: `${String(journal.events.length)} events${journal.invalid > 0 ? `, ${String(journal.invalid)} invalid lines` : ''}`,
  })
  return checks
}
