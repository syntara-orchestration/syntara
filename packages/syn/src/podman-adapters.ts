import { ContainerInspectSchema, MachineListSchema } from './instance-contracts.js'
import type { MachineInfo } from './instance-contracts.js'
import { exec } from './process-adapters.js'
import type { ExecResult } from './process-adapters.js'

export type Connection = string | null

export function podman(
  connection: Connection,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly input?: string } = {}
): Promise<ExecResult> {
  const prefix = connection === null ? [] : ['--connection', connection]
  return exec(['podman', ...prefix, ...args], {
    timeoutMs: options.timeoutMs ?? 120_000,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.input === undefined ? {} : { input: options.input }),
  })
}

export async function listMachines(): Promise<MachineInfo[] | string> {
  const result = await exec(['podman', 'machine', 'list', '--format', 'json'], { timeoutMs: 30_000 })
  if (!result.ok) return `podman machine list failed: ${result.stderr.trim()}`
  try {
    const parsed = MachineListSchema.safeParse(JSON.parse(result.stdout))
    return parsed.success ? parsed.data : `unexpected podman machine list output: ${parsed.error.message}`
  } catch (error) {
    return `podman machine list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`
  }
}

export async function startMachine(name: string, signal: AbortSignal): Promise<ExecResult> {
  return exec(['podman', 'machine', 'start', name], { timeoutMs: 240_000, signal })
}

export type ContainerState = {
  readonly id: string | null
  readonly running: boolean
  readonly labels: Readonly<Record<string, string>>
} | null

export type ResourceState = { readonly labels: Readonly<Record<string, string>> } | null

function resourceLabels(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== 'object' || value === null) return null
  const labels =
    'Labels' in value ? value.Labels : 'labels' in value ? value.labels : 'Config' in value ? value.Config : undefined
  if (typeof labels !== 'object' || labels === null) return null
  const candidate = 'Labels' in labels ? labels.Labels : 'labels' in labels ? labels.labels : labels
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return null
  return Object.fromEntries(
    Object.entries(candidate).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  )
}

export async function inspectContainer(connection: Connection, name: string): Promise<ContainerState> {
  const result = await podman(connection, ['container', 'inspect', '--format', 'json', name], { timeoutMs: 30_000 })
  if (!result.ok) return null
  try {
    const parsed = ContainerInspectSchema.safeParse(JSON.parse(result.stdout))
    const first = parsed.success ? parsed.data[0] : undefined
    return first === undefined
      ? null
      : { id: first.Id ?? null, running: first.State.Running, labels: first.Config.Labels ?? {} }
  } catch {
    return null
  }
}

export async function inspectNetwork(connection: Connection, name: string): Promise<ResourceState> {
  const result = await podman(connection, ['network', 'inspect', name], { timeoutMs: 30_000 })
  if (!result.ok) return null
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed
    const labels = resourceLabels(first)
    return labels === null ? null : { labels }
  } catch {
    return null
  }
}

export async function inspectVolume(connection: Connection, name: string): Promise<ResourceState> {
  const result = await podman(connection, ['volume', 'inspect', name], { timeoutMs: 30_000 })
  if (!result.ok) return null
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed
    const labels = resourceLabels(first)
    return labels === null ? null : { labels }
  } catch {
    return null
  }
}

/** Distinguish a missing container from one whose metadata could not be inspected. */
export async function containerExists(connection: Connection, name: string): Promise<boolean | string> {
  const result = await podman(connection, ['container', 'exists', name], { timeoutMs: 30_000 })
  if (result.ok) return true
  if (result.code === 1) return false
  const stderr = result.stderr.trim()
  return stderr.length > 0 ? stderr : `podman container exists exited ${String(result.code)}`
}

export async function volumeExists(connection: Connection, name: string): Promise<boolean | string> {
  const result = await podman(connection, ['volume', 'exists', name], { timeoutMs: 30_000 })
  if (result.ok) return true
  if (result.code === 1) return false
  const stderr = result.stderr.trim()
  return stderr.length > 0 ? stderr : `podman volume exists exited ${String(result.code)}`
}

export async function containersWithLabel(connection: Connection, label: string): Promise<string[] | string> {
  const result = await podman(connection, ['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}'], {
    timeoutMs: 30_000,
  })
  if (!result.ok) return result.stderr.trim()
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

export async function volumesWithOwner(
  connection: Connection,
  label: string,
  owner: string
): Promise<string[] | string> {
  const result = await podman(
    connection,
    ['volume', 'ls', '--filter', `label=${label}=${owner}`, '--format', '{{.Name}}'],
    { timeoutMs: 30_000 }
  )
  if (!result.ok)
    return result.stderr.trim() === '' ? `podman volume ls exited ${String(result.code)}` : result.stderr.trim()
  const names = result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  for (const name of names) {
    const inspected = await inspectVolume(connection, name)
    if (inspected === null || inspected.labels[label] !== owner) return `could not verify ownership of volume ${name}`
  }
  return names
}

export async function imageExists(connection: Connection, image: string): Promise<boolean> {
  return (await podman(connection, ['image', 'exists', image], { timeoutMs: 30_000 })).ok
}
