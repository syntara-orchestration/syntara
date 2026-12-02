import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { checkCompatibility, DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_PYTHON_COMMAND } from './compat.js';
import { EXIT_CODES, ExpectationsSchema, TOOL_NAME } from './compat-contracts.js';
import type { CompatResult, Expectations } from './compat-contracts.js';
import { describeFinding } from './compat-decide.js';
import {
  adminPassword,
  createContext,
  destroyInstance,
  doctor,
  instanceStatuses,
  logSource,
  nuke,
  nukePlan,
  pruneInstances,
  selectRecord,
  startInstance,
  stopInstance,
  syncAdminPassword,
  track,
} from './instance.js';
import type { Context, InstanceStatus } from './instance.js';
import { CancelledError, ModeSchema, SHARED_PORTS, SynError, UsageError } from './instance-contracts.js';
import type { InstanceRecord } from './instance-contracts.js';

/** Shared with bin/syn, which prints it for --help without Node or dependencies. */
const usage = readFileSync(fileURLToPath(new URL('../usage.txt', import.meta.url)), 'utf8');

const EXIT = { ok: 0, failed: 1, usage: 64, cancelled: 130 } as const;

/* ---------------------------------------------------------------- parsing */

type Flags = {
  readonly values: ReadonlyMap<string, string>;
  readonly switches: ReadonlySet<string>;
  readonly positionals: readonly string[];
};

function parseFlags(
  argv: readonly string[],
  valued: readonly string[],
  switches: readonly string[],
  maxPositionals = 0,
): Flags | string {
  const values = new Map<string, string>();
  const set = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? '';
    if (switches.includes(flag)) {
      set.add(flag);
    } else if (valued.includes(flag)) {
      const value = argv[index + 1];
      if (value === undefined) return `${flag} needs a value`;
      values.set(flag, value);
      index += 1;
    } else if (!flag.startsWith('-') && positionals.length < maxPositionals) {
      positionals.push(flag);
    } else {
      return `unknown argument: ${flag}`;
    }
  }
  return { values, switches: set, positionals };
}

function integer(text: string | undefined, fallback: number, min: number, max: number): number | null {
  if (text === undefined) return fallback;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= min && value <= max ? value : null;
}

function defaultRepo(flags: Flags): string {
  const explicit = flags.values.get('--repo');
  if (explicit !== undefined) return resolve(explicit);
  const fromEnv = process.env['SYNTARA_DIR'];
  return fromEnv !== undefined && fromEnv !== '' && !looksLikeCheckout(process.cwd())
    ? resolve(fromEnv)
    : process.cwd();
}

function looksLikeCheckout(path: string): boolean {
  try {
    readFileSync(resolve(path, 'podman-compose.yml'));
    return true;
  } catch {
    return false;
  }
}

const orNone = (items: readonly string[]) => (items.length === 0 ? 'none' : items.join(', '));

const selection = (flags: Flags) => ({ repo: defaultRepo(flags), instance: flags.values.get('--instance') ?? null });

/* -------------------------------------------------------------- rendering */

const write = (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
const report = (line: string) => process.stderr.write(`${TOOL_NAME}: ${line}\n`);

function urls(record: InstanceRecord): string[] {
  const lines = [`  UI           http://localhost:${String(record.ports.ui)}`];
  if (record.mode === 'full') {
    lines.push(`  API          https://localhost:${String(record.ports.api)}/docs`);
    lines.push(
      `  Temporal UI  http://localhost:${String(SHARED_PORTS.temporalUi)}/namespaces/${record.names.namespace}/workflows`,
    );
  } else {
    lines.push(`  Mock API     http://localhost:${String(record.ports.mock)}`);
  }
  if (record.options.storybook) lines.push(`  Storybook    http://localhost:${String(record.ports.storybook)}`);
  return lines;
}

function renderStatus(statuses: readonly InstanceStatus[], onlyUp: boolean): string {
  const shown = statuses.filter((status) => !onlyUp || status.up);
  if (shown.length === 0) return `${TOOL_NAME}: ${onlyUp ? 'no running instances' : 'no instances'}`;
  return shown
    .map((status) => {
      const record = status.record;
      const marker = status.up ? '●' : '○';
      const header = `${marker} ${record.id}  ${record.branch ?? '(detached)'}  ${record.mode}  ${status.up ? 'up' : record.state}  ${record.worktree}`;
      const processes =
        status.processes.length === 0
          ? ''
          : `\n  processes    ${status.processes.map((entry) => `${entry.name}=${entry.alive ? 'up' : 'down'}`).join(' ')}`;
      const failure =
        record.state === 'failed' && record.lastError !== null
          ? `\n  last error   ${record.lastError.split('\n')[0] ?? ''}`
          : '';
      return `${header}\n${urls(record).join('\n')}${processes}${failure}`;
    })
    .join('\n\n');
}

function renderCompat(result: CompatResult, repo: string, tool: string): string {
  const header = `${TOOL_NAME}: ${tool} compatibility with ${repo}: ${result.outcome}`;
  if (result.outcome === 'unknown') return `${header}\n  reason: ${result.reason}\n  ${result.detail}`;
  return [
    header,
    ...result.findings.map((finding) => `  ${finding.severity === 'breaking' ? '✗' : '⚠'} ${describeFinding(finding)}`),
  ].join('\n');
}

/* ------------------------------------------------------------- utilities */

function expectationsPath(name: string): string {
  if (name === 'syn') return fileURLToPath(new URL('../expectations/syn.json', import.meta.url));
  return resolve(name);
}

function loadExpectations(name: string): Expectations | string {
  const path = expectationsPath(name);
  try {
    return ExpectationsSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    return `invalid expectations ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function runInherited(command: readonly string[]): Promise<number> {
  const [executable, ...args] = command;
  if (executable === undefined) return Promise.resolve(EXIT.failed);
  return new Promise((done) => {
    const child = spawn(executable, args, { stdio: 'inherit' });
    child.on('error', () => done(EXIT.failed));
    child.on('close', (code) => done(code ?? EXIT.failed));
  });
}

function pipeTo(command: readonly string[], input: string): Promise<boolean> {
  const [executable, ...args] = command;
  if (executable === undefined) return Promise.resolve(false);
  return new Promise((done) => {
    const child = spawn(executable, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
    child.stdin.end(input);
  });
}

/* --------------------------------------------------------------- commands */

type Handler = (argv: readonly string[], ctx: Context) => Promise<number>;

function usageError(message: string): number {
  process.stderr.write(`${TOOL_NAME}: ${message}\nRun '${TOOL_NAME} help' for usage.\n`);
  return EXIT.usage;
}

const startFlags = ['--repo', '--mode'] as const;

async function start(argv: readonly string[], ctx: Context, operation: 'start' | 'restart'): Promise<number> {
  const flags = parseFlags(argv, [...startFlags], ['--storybook', '--no-storybook', '--mcp', '--no-mcp']);
  if (typeof flags === 'string') return usageError(flags);
  if (flags.switches.has('--storybook') && flags.switches.has('--no-storybook'))
    return usageError('--storybook and --no-storybook conflict');
  if (flags.switches.has('--mcp') && flags.switches.has('--no-mcp')) return usageError('--mcp and --no-mcp conflict');
  const toggle = (on: string, off: string) => (flags.switches.has(on) ? true : flags.switches.has(off) ? false : null);
  const modeText = flags.values.get('--mode');
  const mode = modeText === undefined ? null : ModeSchema.safeParse(modeText);
  if (mode !== null && !mode.success) return usageError('--mode must be full or mock');
  const request = {
    mode: mode?.data ?? null,
    storybook: toggle('--storybook', '--no-storybook'),
    mcp: toggle('--mcp', '--no-mcp'),
  };
  const record = await track(ctx, operation, null, () => startInstance(ctx, defaultRepo(flags), request));
  write(
    `${TOOL_NAME}: instance ${record.id} (${record.branch ?? 'detached'}, ${record.mode}) is up\n${urls(record).join('\n')}\n  Admin        admin / ${TOOL_NAME} pw-copy\n  Logs         ${TOOL_NAME} logs api|worker|background-worker|ui`,
  );
  return EXIT.ok;
}

const commands: Record<string, Handler> = {
  start: (argv, ctx) => start(argv, ctx, 'start'),
  restart: (argv, ctx) => start(argv, ctx, 'restart'),

  async stop(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance'], ['--all']);
    if (typeof flags === 'string') return usageError(flags);
    const targets = flags.switches.has('--all')
      ? (await instanceStatuses(ctx)).map((status) => status.record)
      : [await selectRecord(ctx, selection(flags))];
    let failed = false;
    for (const record of targets) {
      try {
        await track(ctx, 'stop', record.id, () => stopInstance(ctx, record));
        write(`${TOOL_NAME}: instance ${record.id} stopped`);
      } catch (error) {
        failed = true;
        report(`stop ${record.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (targets.length === 0) write(`${TOOL_NAME}: no instances`);
    return failed ? EXIT.failed : EXIT.ok;
  },

  async destroy(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance'], []);
    if (typeof flags === 'string') return usageError(flags);
    const record = await selectRecord(ctx, selection(flags));
    const result = await track(ctx, 'destroy', record.id, () => destroyInstance(ctx, record));
    if (result === null) throw new UsageError(`instance ${record.id} no longer exists`);
    write(`${TOOL_NAME}: instance ${result.id} destroyed${result.databaseDropped ? ' (database dropped)' : ''}`);
    return EXIT.ok;
  },

  async prune(argv, ctx) {
    if (argv.length > 0) return usageError(`unknown argument: ${argv[0] ?? ''}`);
    const outcome = await track(ctx, 'prune', null, async () => {
      const result = await pruneInstances(ctx);
      write(
        result.destroyed.length === 0
          ? `${TOOL_NAME}: nothing destroyed`
          : result.destroyed.map((entry) => `${TOOL_NAME}: destroyed ${entry.id}`).join('\n'),
      );
      if (result.problems.length > 0)
        throw new SynError(
          'environment',
          `could not prune ${String(result.problems.length)} instance(s):\n${result.problems.join('\n')}`,
        );
      return result;
    });
    return outcome.problems.length === 0 ? EXIT.ok : EXIT.failed;
  },

  async nuke(argv, ctx) {
    const flags = parseFlags(argv, [], ['--yes']);
    if (typeof flags === 'string') return usageError(flags);
    const plan = await nukePlan(ctx);
    const summary = [
      `instances: ${orNone(plan.instances)}`,
      `podman machine: ${plan.connection ?? 'none running (containers and volumes cannot be listed)'}`,
      `containers: ${orNone(plan.containers)}`,
      `volumes: ${orNone(plan.volumes)}`,
      `state: ${plan.stateDirectory} (instances, shared, audit, locks; the journal is kept)`,
    ];
    if (!flags.switches.has('--yes')) {
      write(
        `${TOOL_NAME} nuke would remove only Syn-owned resources:\n${summary.map((line) => `  ${line}`).join('\n')}\nRun '${TOOL_NAME} nuke --yes' to remove them.`,
      );
      return EXIT.ok;
    }
    let problems: readonly string[] = [];
    try {
      await track(ctx, 'nuke', null, async () => {
        const found = await nuke(ctx, plan);
        if (found.length > 0) throw new SynError('environment', found.join('\n'));
      });
    } catch (error) {
      if (!(error instanceof SynError)) throw error;
      problems = error.message.split('\n');
    }
    if (problems.length > 0) {
      report(`nuke incomplete; state was kept so nothing is forgotten:\n  ${problems.join('\n  ')}`);
      return EXIT.failed;
    }
    write(`${TOOL_NAME}: removed\n${summary.map((line) => `  ${line}`).join('\n')}`);
    return EXIT.ok;
  },

  async list(argv, ctx) {
    const flags = parseFlags(argv, [], ['--json']);
    if (typeof flags === 'string') return usageError(flags);
    const statuses = (await instanceStatuses(ctx)).filter((status) => status.up);
    write(flags.switches.has('--json') ? JSON.stringify(statuses, null, 2) : renderStatus(statuses, true));
    return EXIT.ok;
  },

  async status(argv, ctx) {
    const flags = parseFlags(argv, [], ['--json']);
    if (typeof flags === 'string') return usageError(flags);
    const statuses = await instanceStatuses(ctx);
    write(flags.switches.has('--json') ? JSON.stringify(statuses, null, 2) : renderStatus(statuses, false));
    return EXIT.ok;
  },

  async logs(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance', '-n'], ['-f'], 1);
    if (typeof flags === 'string') return usageError(flags);
    const lines = integer(flags.values.get('-n'), 200, 1, 100_000);
    if (lines === null) return usageError('-n must be a positive number');
    const record = await selectRecord(ctx, selection(flags));
    const source = await logSource(record, flags.positionals[0] ?? 'api');
    const follow = flags.switches.has('-f') ? ['-f'] : [];
    return source.kind === 'file'
      ? runInherited(['tail', '-n', String(lines), ...follow, source.path])
      : runInherited([
          'podman',
          '--connection',
          source.connection,
          'logs',
          '--tail',
          String(lines),
          ...follow,
          source.name,
        ]);
  },

  async url(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance'], []);
    if (typeof flags === 'string') return usageError(flags);
    const record = await selectRecord(ctx, selection(flags));
    write(`http://localhost:${String(record.ports.ui)}`);
    return EXIT.ok;
  },

  async 'admin-password'(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance'], []);
    if (typeof flags === 'string') return usageError(flags);
    const record = await selectRecord(ctx, selection(flags));
    await syncAdminPassword(ctx, record);
    write(`${TOOL_NAME}: admin password synced into ${record.names.database}`);
    return EXIT.ok;
  },

  async 'pw-copy'(argv, ctx) {
    const flags = parseFlags(argv, ['--repo', '--instance'], []);
    if (typeof flags === 'string') return usageError(flags);
    const password = await adminPassword(await selectRecord(ctx, selection(flags)));
    if (!(await pipeTo(['pbcopy'], password))) throw new SynError('environment', 'pbcopy failed');
    write(`${TOOL_NAME}: admin password copied (user: admin)`);
    return EXIT.ok;
  },

  async doctor(argv, ctx) {
    if (argv[0] === 'compat') return doctorCompat(argv.slice(1), ctx.signal);
    const flags = parseFlags(argv, [], ['--json']);
    if (typeof flags === 'string') return usageError(flags);
    const checks = await doctor(ctx);
    write(
      flags.switches.has('--json')
        ? JSON.stringify(checks, null, 2)
        : checks.map((check) => `${check.ok ? '✓' : '✗'} ${check.name.padEnd(22)} ${check.detail}`).join('\n'),
    );
    return checks.every((check) => check.ok) ? EXIT.ok : EXIT.failed;
  },
};

const CompatArgumentsSchema = z.strictObject({
  repo: z.string().min(1),
  expectations: z.string().min(1),
  python: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().int().min(1_000).max(600_000),
  json: z.boolean(),
});

/** Any failure to gather evidence is 'unknown' (3), never exit 1, which means 'compatible with warnings'. */
async function doctorCompat(argv: readonly string[], signal: AbortSignal): Promise<number> {
  const flags = parseFlags(argv, ['--repo', '--expectations', '--python', '--timeout-ms'], ['--json']);
  if (typeof flags === 'string') return usageError(flags);
  const checked = CompatArgumentsSchema.safeParse({
    repo: defaultRepo(flags),
    expectations: flags.values.get('--expectations') ?? 'syn',
    python: (flags.values.get('--python')?.split(' ') ?? [...DEFAULT_PYTHON_COMMAND]).filter((part) => part !== ''),
    timeoutMs: integer(flags.values.get('--timeout-ms'), DEFAULT_PROBE_TIMEOUT_MS, 1_000, 600_000),
    json: flags.switches.has('--json'),
  });
  if (!checked.success)
    return usageError(checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
  const args = checked.data;
  const expectations = loadExpectations(args.expectations);
  if (typeof expectations === 'string') return usageError(expectations);
  let result: CompatResult;
  try {
    result = await checkCompatibility(args.repo, expectations, {
      pythonCommand: args.python,
      timeoutMs: args.timeoutMs,
      signal,
    });
  } catch (error) {
    result = {
      outcome: 'unknown',
      reason: 'probe-failed',
      detail: `doctor compat failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (signal.aborted) return EXIT.cancelled;
  write(
    args.json
      ? JSON.stringify({ tool: expectations.tool, repo: args.repo, ...result }, null, 2)
      : renderCompat(result, args.repo, expectations.tool),
  );
  return EXIT_CODES[result.outcome];
}

/* ------------------------------------------------------------------- main */

export async function main(argv: readonly string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === 'help' || first === '--help' || first === '-h') {
    write(usage);
    return EXIT.ok;
  }
  const name = first === undefined || first.startsWith('-') ? 'start' : first;
  const args = first === undefined || first.startsWith('-') ? argv : rest;
  const handler = commands[name];
  if (handler === undefined) return usageError(`unknown command: ${name}`);

  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = () => {
    interrupts += 1;
    if (interrupts === 1) {
      report('cancelling; cleaning up what this command started (press again to exit immediately)');
      controller.abort();
    } else {
      process.exit(EXIT.cancelled);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const ctx = createContext(report, controller.signal);
  try {
    return await handler(args, ctx);
  } catch (error) {
    if (error instanceof UsageError) return usageError(error.message);
    if (error instanceof CancelledError || controller.signal.aborted) {
      report('cancelled');
      return EXIT.cancelled;
    }
    const category = error instanceof SynError ? ` [${error.category}]` : ' [tool]';
    report(`${name} failed${category}: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT.failed;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** Compare real paths: Node resolves symlinks in import.meta.url but not in argv[1]. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2));
}
