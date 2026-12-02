import { createHash } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { JournalEventSchema } from './instance-contracts.js';
import type { JournalEvent } from './instance-contracts.js';

export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env['SYN_STATE_DIR'] ?? join(env['XDG_STATE_HOME'] ?? join(homedir(), '.local/state'), 'syn');
}

export function layout(root: string) {
  return {
    root,
    instances: join(root, 'instances'),
    generations: join(root, 'generations'),
    logs: join(root, 'logs'),
    audit: join(root, 'audit'),
    shared: join(root, 'shared'),
    journal: join(root, 'journal.jsonl'),
  };
}
export type Layout = ReturnType<typeof layout>;

export type JsonRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'invalid'; readonly error: string };

export async function readJson(path: string): Promise<JsonRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const value: unknown = JSON.parse(text);
    return { kind: 'ok', value };
  } catch (error) {
    return { kind: 'invalid', error: error instanceof Error ? error.message : String(error) };
  }
}

/** Write via rename so readers never observe a partial file. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function listJsonFiles(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith('.json')).map((name) => join(directory, name));
  } catch {
    return [];
  }
}

export async function removePath(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await cp(from, to, { recursive: true, force: true });
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

export async function tailFile(path: string, lines: number): Promise<string> {
  const text = await readText(path);
  return text === null ? '' : text.trimEnd().split('\n').slice(-lines).join('\n');
}

/** Keep one previous log per process so a failed start's output survives the next attempt. */
export async function rotateLog(path: string): Promise<void> {
  if (await exists(path)) await rename(path, `${path}.1`);
}

export async function appendJournal(path: string, event: JournalEvent): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${JSON.stringify(JournalEventSchema.parse(event))}\n`, { mode: 0o600 });
}

/** Invalid lines are counted and reported, never dropped silently. */
export async function readJournal(
  path: string,
): Promise<{ readonly events: JournalEvent[]; readonly invalid: number }> {
  const text = await readText(path);
  if (text === null) return { events: [], invalid: 0 };
  const events: JournalEvent[] = [];
  let invalid = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JournalEventSchema.safeParse(JSON.parse(line));
      if (parsed.success) events.push(parsed.data);
      else invalid += 1;
    } catch {
      invalid += 1;
    }
  }
  return { events, invalid };
}

export type Release = () => Promise<void>;

/**
 * Exclusive lock held as a listening socket on 127.0.0.1:port. The kernel releases it the
 * moment the owner exits, however it exits (crash, SIGKILL, reboot), so a lock is never
 * stale and nothing has to judge whether an owner is alive. Returns null on timeout or
 * cancel. If an unrelated program holds the port, the caller times out with the port named.
 */
export async function acquireLock(
  port: number,
  options: { readonly timeoutMs: number; readonly signal: AbortSignal },
): Promise<Release | null> {
  const until = Date.now() + options.timeoutMs;
  while (!options.signal.aborted) {
    const server = createServer((socket) => socket.destroy());
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(true));
    });
    if (bound) {
      server.unref();
      return () => new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (Date.now() > until) return null;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/** True when something is listening on the lock's port. */
export function lockHeld(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** Content digest of a directory tree (paths and bytes), for detecting configuration drift. */
export async function treeDigest(root: string): Promise<string> {
  const hash = createHash('sha256');
  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(join(directory, entry.name), `${relative}/`);
      } else if (entry.isFile()) {
        hash.update(`${relative}\0`);
        hash.update(await readFile(join(directory, entry.name)));
      }
    }
  };
  await walk(root, '');
  return hash.digest('hex').slice(0, 16);
}
