import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createConnection } from 'node:net';

export type ExecResult = {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
};

export type ExecOptions = {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly input?: string;
  readonly signal?: AbortSignal;
};

const OUTPUT_LIMIT = 400_000;

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone.
  }
}

/** Run to completion in its own process group. The deadline and cancellation kill the whole group. */
export function exec(command: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const [executable, ...args] = command;
  if (executable === undefined)
    return Promise.resolve({
      ok: false,
      code: null,
      stdout: '',
      stderr: 'empty command',
      timedOut: false,
      aborted: false,
    });
  if (options.signal?.aborted === true)
    return Promise.resolve({ ok: false, code: null, stdout: '', stderr: 'cancelled', timedOut: false, aborted: true });
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killGroup(child.pid, 'SIGKILL');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, 'SIGKILL');
    }, options.timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stdout.length < OUTPUT_LIMIT) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < OUTPUT_LIMIT) stderr += chunk;
    });
    const finish = (code: number | null, extra: string) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: code === 0 && !timedOut && !aborted,
        code,
        stdout,
        stderr: `${stderr}${extra}`,
        timedOut,
        aborted,
      });
    };
    child.on('error', (error) => finish(null, error.message));
    child.on('close', (code) => finish(code, ''));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

/** Start a long-running process as its own group leader with output appended to a log file. */
export function spawnDetached(
  command: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly log: string },
): { readonly pid: number } | { readonly error: string } {
  const [executable, ...args] = command;
  if (executable === undefined) return { error: 'empty command' };
  const fd = openSync(options.log, 'a', 0o600);
  try {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    child.on('error', () => undefined);
    child.unref();
    return child.pid === undefined ? { error: `${executable} did not start` } : { pid: child.pid };
  } finally {
    closeSync(fd);
  }
}

/** Kernel start time of a process, or null when it no longer exists. */
export async function processStartTime(pid: number): Promise<string | null> {
  const result = await exec(['ps', '-o', 'lstart=', '-p', String(pid)], { timeoutMs: 10_000 });
  const value = result.stdout.trim();
  return result.ok && value !== '' ? value : null;
}

/** Every PID in a process group. */
export async function groupMembers(pgid: number): Promise<number[]> {
  const result = await exec(['ps', '-A', '-o', 'pid=,pgid='], { timeoutMs: 10_000 });
  if (!result.ok) return [];
  const members: number[] = [];
  for (const line of result.stdout.split('\n')) {
    const [pid, group] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && group === pgid && Number.isInteger(pid)) members.push(pid);
  }
  return members;
}

export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  killGroup(pgid, signal);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** HTTP status of a GET, or null when nothing answers. Local development certificates are self-signed. */
export function httpStatus(url: string, timeoutMs = 5_000): Promise<number | null> {
  return new Promise((resolve) => {
    const request = url.startsWith('https:')
      ? httpsRequest(url, { method: 'GET', rejectUnauthorized: false, timeout: timeoutMs })
      : httpRequest(url, { method: 'GET', timeout: timeoutMs });
    request.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? null);
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
    request.end();
  });
}
