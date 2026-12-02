import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { ComposeFileSchema, ExpectationsSchema, ProbeFactsSchema } from './compat-contracts.js';
import type { Expectations, ProbeFacts, StaticFacts, UnknownReason } from './compat-contracts.js';

export const PROBE_PATH = fileURLToPath(new URL('./compat-probe.py', import.meta.url));
export const DEFAULT_PYTHON_COMMAND: readonly string[] = ['uv', 'run', '--no-sync', 'python'];
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000;

export type Unknown = { readonly ok: false; readonly reason: UnknownReason; readonly detail: string };
export type Gathered<T> = { readonly ok: true; readonly value: T } | Unknown;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadExpectations(path: string): Promise<Expectations> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  return ExpectationsSchema.parse(raw);
}

/** Variables referenced as ${NAME…} for Compose interpolation; $${…} is an escaped container-side reference. */
export function composeInterpolationVariables(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/(?<!\$)\$(?:\{([A-Z][A-Z0-9_]*)|([A-Z][A-Z0-9_]*))/g)].flatMap((match) => {
      const name = match[1] ?? match[2];
      return name === undefined ? [] : [name];
    }),
  );
}

/**
 * Whether make knows a target, asked of make itself with a dry run (-n), so includes,
 * pattern rules and every Makefile feature count exactly as make sees them. Recipes are
 * not run. "No rule to make target" without "needed by" means the target itself is
 * missing; any other failure is reported, never treated as present or missing.
 */
function makeKnows(directory: string, target: string): Promise<boolean | string> {
  return new Promise((resolve) => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== 'MAKEFLAGS' && key !== 'MFLAGS' && key !== 'MAKELEVEL'),
    );
    execFile('make', ['-C', directory, '-n', target], { timeout: 30_000, env }, (error, _stdout, stderr) => {
      if (error === null) resolve(true);
      else if (stderr.includes('No rule to make target') && !stderr.includes('needed by')) resolve(false);
      else
        resolve(`make -n ${target} failed: ${(stderr.trim() === '' ? error.message : stderr.trim()).slice(0, 1000)}`);
    });
  });
}

export async function readStaticFacts(
  repo: string,
  expectedTargets: readonly { readonly directory: string; readonly target: string }[],
): Promise<Gathered<StaticFacts>> {
  let composeText: string;
  try {
    composeText = await readFile(join(repo, 'podman-compose.yml'), 'utf8');
  } catch (error) {
    return { ok: false, reason: 'compose-unreadable', detail: message(error) };
  }
  const parsed = ComposeFileSchema.safeParse(
    ((): unknown => {
      try {
        return parseYaml(composeText);
      } catch {
        return undefined;
      }
    })(),
  );
  if (!parsed.success) return { ok: false, reason: 'compose-invalid', detail: parsed.error.message.slice(0, 2000) };

  const makeTargets = new Map<string, Set<string>>();
  for (const { directory, target } of expectedTargets) {
    const known = await makeKnows(join(repo, directory), target);
    if (typeof known === 'string')
      return { ok: false, reason: 'makefile-unreadable', detail: `${directory}: ${known}` };
    const present = makeTargets.get(directory) ?? new Set<string>();
    if (known) present.add(target);
    makeTargets.set(directory, present);
  }
  return {
    ok: true,
    value: {
      compose: parsed.data,
      composeInterpolationVariables: composeInterpolationVariables(composeText),
      makeTargets,
    },
  };
}

export type ProbeOptions = {
  readonly cwd: string;
  readonly pythonCommand: readonly string[];
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
};

type ProcessOutcome =
  | { readonly kind: 'exited'; readonly code: number | null; readonly stderr: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'spawn-error'; readonly detail: string };

function runBounded(command: readonly string[], input: string, options: ProbeOptions): Promise<ProcessOutcome> {
  const [executable, ...args] = command;
  if (executable === undefined) return Promise.resolve({ kind: 'spawn-error', detail: 'empty python command' });
  return new Promise((resolve) => {
    // A separate process group lets a timeout stop uv and the interpreter it starts.
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    const finish = (outcome: ProcessOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group already exited.
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish({ kind: 'timeout' });
    }, options.timeoutMs);
    const onAbort = () => {
      killGroup();
      finish({ kind: 'cancelled' });
    };
    if (options.signal?.aborted === true) onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('close', () => options.signal?.removeEventListener('abort', onAbort));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 8_000) stderr += chunk;
    });
    child.on('error', (error) => finish({ kind: 'spawn-error', detail: error.message }));
    child.on('close', (code) => finish({ kind: 'exited', code, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export async function runProbe(
  request: { readonly modules: readonly string[]; readonly settingsClass: string },
  options: ProbeOptions,
): Promise<Gathered<ProbeFacts>> {
  const directory = await mkdtemp(join(tmpdir(), 'syn-probe-'));
  const output = join(directory, 'facts.json');
  try {
    const outcome = await runBounded([...options.pythonCommand, PROBE_PATH, output], JSON.stringify(request), options);
    switch (outcome.kind) {
      case 'timeout':
        return { ok: false, reason: 'probe-timeout', detail: `no result within ${String(options.timeoutMs)} ms` };
      case 'cancelled':
        return { ok: false, reason: 'probe-cancelled', detail: 'cancelled before the probe finished' };
      case 'spawn-error':
        return { ok: false, reason: 'probe-failed', detail: outcome.detail };
      case 'exited':
        break;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(output, 'utf8'));
    } catch (error) {
      const tail = outcome.stderr.trim().split('\n').slice(-5).join('\n');
      return {
        ok: false,
        reason: 'probe-failed',
        detail: `exit ${String(outcome.code)}; ${message(error)}${tail === '' ? '' : `; stderr: ${tail}`}`.slice(
          0,
          2000,
        ),
      };
    }
    const facts = ProbeFactsSchema.safeParse(raw);
    if (!facts.success)
      return { ok: false, reason: 'probe-output-invalid', detail: facts.error.message.slice(0, 2000) };
    return { ok: true, value: facts.data };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
