import { ContainerInspectSchema, MachineListSchema } from './instance-contracts.js';
import type { MachineInfo } from './instance-contracts.js';
import { exec } from './process-adapters.js';
import type { ExecResult } from './process-adapters.js';

export type Connection = string | null;

export function podman(
  connection: Connection,
  args: readonly string[],
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly input?: string } = {},
): Promise<ExecResult> {
  const prefix = connection === null ? [] : ['--connection', connection];
  return exec(['podman', ...prefix, ...args], {
    timeoutMs: options.timeoutMs ?? 120_000,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.input === undefined ? {} : { input: options.input }),
  });
}

export async function listMachines(): Promise<MachineInfo[] | string> {
  const result = await exec(['podman', 'machine', 'list', '--format', 'json'], { timeoutMs: 30_000 });
  if (!result.ok) return `podman machine list failed: ${result.stderr.trim()}`;
  try {
    const parsed = MachineListSchema.safeParse(JSON.parse(result.stdout));
    return parsed.success ? parsed.data : `unexpected podman machine list output: ${parsed.error.message}`;
  } catch (error) {
    return `podman machine list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function startMachine(name: string, signal: AbortSignal): Promise<ExecResult> {
  return exec(['podman', 'machine', 'start', name], { timeoutMs: 240_000, signal });
}

export type ContainerState = { readonly running: boolean; readonly labels: Readonly<Record<string, string>> } | null;

export async function inspectContainer(connection: Connection, name: string): Promise<ContainerState> {
  const result = await podman(connection, ['container', 'inspect', '--format', 'json', name], { timeoutMs: 30_000 });
  if (!result.ok) return null;
  try {
    const parsed = ContainerInspectSchema.safeParse(JSON.parse(result.stdout));
    const first = parsed.success ? parsed.data[0] : undefined;
    return first === undefined ? null : { running: first.State.Running, labels: first.Config.Labels ?? {} };
  } catch {
    return null;
  }
}

export async function containersWithLabel(connection: Connection, label: string): Promise<string[] | string> {
  const result = await podman(connection, ['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}'], {
    timeoutMs: 30_000,
  });
  if (!result.ok) return result.stderr.trim();
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export async function volumesWithPrefix(connection: Connection, prefix: string): Promise<string[] | string> {
  const result = await podman(connection, ['volume', 'ls', '--format', '{{.Name}}'], { timeoutMs: 30_000 });
  if (!result.ok)
    return result.stderr.trim() === '' ? `podman volume ls exited ${String(result.code)}` : result.stderr.trim();
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix));
}

export async function imageExists(connection: Connection, image: string): Promise<boolean> {
  return (await podman(connection, ['image', 'exists', image], { timeoutMs: 30_000 })).ok;
}
