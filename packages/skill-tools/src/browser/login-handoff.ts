/**
 * Prepare or remove a short-lived local browser login handoff without printing
 * credentials. The generated script verifies the exact origin, submits the
 * local account form, and resolves with a sanitized status.
 */
import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const TEMP_PREFIX = 'syn-qa-login-';
const HANDOFF_FILE = 'login_once.js';
const MAX_SECRET_BYTES = 4096;
const DEFAULT_TTL_SECONDS = 180;
const cliPath = fileURLToPath(new URL('../qa-run-cli.ts', import.meta.url));
const loaderPath = fileURLToPath(new URL('../../../node_modules/tsx/dist/loader.mjs', import.meta.url));

const SynStatusSchema = z.array(
  z
    .object({
      record: z
        .object({
          id: z.string().regex(/^[0-9a-f]{10}$/),
          branch: z.string().nullable(),
          worktree: z.string().min(1),
          mode: z.enum(['full', 'mock']),
          state: z.string(),
          ports: z
            .object({
              ui: z.number().int().min(1).max(65535),
              api: z.number().int().min(1).max(65535).optional(),
              mock: z.number().int().min(1).max(65535).optional(),
            })
            .loose(),
          names: z
            .object({ database: z.string().regex(/^syn_[0-9a-f]{10}_g\d+$/) })
            .loose()
            .optional(),
        })
        .loose(),
      processes: z.array(z.object({ name: z.string(), alive: z.boolean() }).loose()),
    })
    .loose(),
);

export class HandoffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandoffError';
  }
}

type ParsedArgs =
  | { readonly kind: 'help' }
  | { readonly kind: 'cleanup'; readonly directory: string }
  | { readonly kind: 'expire'; readonly directory: string; readonly seconds: number }
  | {
      readonly kind: 'prepare';
      readonly repo: string;
      readonly expectedBranch: string;
      readonly origin: string;
      readonly ttlSeconds: number;
    };

function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 1 && (argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h')) return { kind: 'help' };
  const values = new Map<string, string>();
  let cleanup: string | undefined;
  let expire: [string, string] | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--cleanup') {
      cleanup = argv[index + 1];
      if (cleanup === undefined) throw new HandoffError('--cleanup needs a directory');
      index += 1;
    } else if (flag === '--expire') {
      const directory = argv[index + 1];
      const seconds = argv[index + 2];
      if (directory === undefined || seconds === undefined)
        throw new HandoffError('--expire needs a directory and seconds');
      expire = [directory, seconds];
      index += 2;
    } else if (flag === '--repo' || flag === '--expected-branch' || flag === '--origin' || flag === '--ttl-seconds') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new HandoffError(`${flag} needs a value`);
      if (values.has(flag)) throw new HandoffError(`${flag} was supplied more than once`);
      values.set(flag, value);
      index += 1;
    } else {
      throw new HandoffError(`Unknown argument: ${flag ?? ''}`);
    }
  }
  if (cleanup !== undefined) {
    if (values.size > 0) throw new HandoffError('--cleanup cannot be combined with preparation options');
    return { kind: 'cleanup', directory: cleanup };
  }
  if (expire !== undefined) {
    const seconds = Number(expire[1]);
    if (!Number.isInteger(seconds) || seconds < 0)
      throw new HandoffError('--expire seconds must be a non-negative integer');
    return { kind: 'expire', directory: expire[0], seconds };
  }
  const repo = values.get('--repo');
  const expectedBranch = values.get('--expected-branch');
  const origin = values.get('--origin');
  if (repo === undefined || expectedBranch === undefined || origin === undefined) {
    throw new HandoffError('--repo, --expected-branch, and --origin are required');
  }
  const ttlSeconds = Number(values.get('--ttl-seconds') ?? DEFAULT_TTL_SECONDS);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) {
    throw new HandoffError('--ttl-seconds must be between 30 and 600');
  }
  return { kind: 'prepare', repo, expectedBranch, origin, ttlSeconds };
}

function run(command: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.error !== undefined) throw new HandoffError(`Required command not found: ${command}`);
  if (result.status !== 0) throw new HandoffError(`Command failed: ${command} ${args.join(' ')}`);
  return result.stdout.trim();
}

function isPrivateFile(path: string, expectedMode: number): boolean {
  try {
    const info = lstatSync(path);
    const uid = process.getuid?.();
    return (
      !info.isSymbolicLink() &&
      info.isFile() &&
      (info.mode & 0o777) === expectedMode &&
      (uid === undefined || info.uid === uid)
    );
  } catch {
    return false;
  }
}

function isPrivateDirectory(path: string, expectedMode: number): boolean {
  try {
    const info = lstatSync(path);
    const uid = process.getuid?.();
    return (
      !info.isSymbolicLink() &&
      info.isDirectory() &&
      (info.mode & 0o777) === expectedMode &&
      (uid === undefined || info.uid === uid)
    );
  } catch {
    return false;
  }
}

function validateOrigin(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HandoffError('The login handoff requires the exact local http://localhost:<port> UI origin');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== 'localhost' ||
    parsed.port === '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new HandoffError('The login handoff requires the exact local http://localhost:<port> UI origin');
  }
  return `http://localhost:${parsed.port}`;
}

function readSecret(secretPath: string): string {
  const uid = process.getuid?.();
  for (const parent of [dirname(dirname(secretPath)), dirname(secretPath)]) {
    let info;
    try {
      info = lstatSync(parent);
    } catch {
      throw new HandoffError('Could not safely inspect the worktree password directory');
    }
    if (
      info.isSymbolicLink() ||
      !info.isDirectory() ||
      (uid !== undefined && info.uid !== uid) ||
      (info.mode & 0o022) !== 0
    ) {
      throw new HandoffError('The worktree password directory is not privately owned');
    }
  }
  let fd: number;
  try {
    fd = openSync(secretPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new HandoffError('Could not safely open the worktree admin password file');
  }
  try {
    const info = fstatSync(fd);
    const uid = process.getuid?.();
    if (
      !info.isFile() ||
      (uid !== undefined && info.uid !== uid) ||
      // The secret generator makes the file readable (0644) inside a private
      // directory. Reject only group/world-writable files.
      (info.mode & 0o022) !== 0 ||
      info.size <= 0 ||
      info.size > MAX_SECRET_BYTES
    ) {
      throw new HandoffError('The worktree admin password file is not a safe private file');
    }
    const value = readFileSync(fd)
      .toString('utf8')
      .replace(/[\r\n]+$/, '');
    if (value.length === 0 || value.includes('\u0000'))
      throw new HandoffError('The worktree admin password file is empty or invalid');
    return value;
  } finally {
    closeSync(fd);
  }
}

function hasMakeSynTarget(repo: string): boolean {
  const makefile = join(repo, 'Makefile');
  if (!existsSync(makefile)) return false;
  return /^syn:/m.test(readFileSync(makefile, 'utf8'));
}

function synStatusJson(repo: string): string {
  const configured = process.env['SYN_BIN'];
  if (configured !== undefined && configured.length > 0) return run(resolve(configured), ['status', '--json'], repo);
  if (hasMakeSynTarget(repo)) {
    const made = spawnSync('make', ['-s', '-C', repo, 'syn', 'ARGS=status --json'], { cwd: repo, encoding: 'utf8' });
    if (made.error === undefined && made.status === 0) return made.stdout.trim();
    throw new HandoffError(
      `make syn failed: ${made.stderr.trim() === '' ? 'status --json did not run' : made.stderr.trim()}`,
    );
  }
  const installed = spawnSync('syn', ['status', '--json'], { cwd: repo, encoding: 'utf8' });
  if (installed.error === undefined && installed.status === 0) return installed.stdout.trim();
  throw new HandoffError(
    'Cannot find syn; set SYN_BIN, add syn to PATH, or run from a checkout with the make syn target',
  );
}

function resolveUiPort(repo: string, expectedBranch: string): number {
  let statuses: z.infer<typeof SynStatusSchema>;
  try {
    statuses = SynStatusSchema.parse(JSON.parse(synStatusJson(repo)));
  } catch (error) {
    throw new HandoffError(
      error instanceof z.ZodError
        ? 'syn status --json returned an unsupported instance list'
        : 'Could not read syn status --json',
    );
  }
  const worktree = realpathSync(repo);
  const matches = statuses.filter((status) => {
    try {
      return realpathSync(status.record.worktree) === worktree;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) {
    throw new HandoffError(
      matches.length === 0
        ? `syn status has no instance for checkout ${worktree}`
        : `syn status has multiple instances for checkout ${worktree}`,
    );
  }
  const status = matches[0];
  if (status === undefined) throw new HandoffError('syn status did not return a matching instance');
  if (status.record.branch !== expectedBranch)
    throw new HandoffError('The matching syn instance branch does not match the PR branch');
  if (status.record.state !== 'running')
    throw new HandoffError(`The matching syn instance is not running; state=${status.record.state}`);
  if (status.record.mode !== 'full')
    throw new HandoffError('The browser login handoff requires a full-mode syn instance');
  const alive = new Map(status.processes.map((process) => [process.name, process.alive]));
  if (alive.get('ui') !== true) throw new HandoffError('The matching syn UI process is not running');
  if (alive.get('api') !== true) throw new HandoffError('The matching syn API process is not running');
  return status.record.ports.ui;
}

function loginScript(origin: string, password: string): string {
  return `(async () => {
  const expectedOrigin = ${JSON.stringify(origin)};
  let passwordValue = ${JSON.stringify(password)};
  try {
    if (window.location.origin !== expectedOrigin) return { status: 'wrong_origin' };

    const visible = (element) => Boolean(element && element.getClientRects().length);
    const waitFor = async (predicate, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return null;
    };

    const loginMode = await waitFor(() => {
      const username = document.querySelector('#pf-login-username-id');
      if (visible(username)) return { form: true };
      const localLoginLink = [...document.querySelectorAll('button')]
        .find((button) => visible(button) && button.textContent.trim() === 'Sign in using local account');
      return localLoginLink ? { localLoginLink } : null;
    });
    if (!loginMode) return { status: 'login_fields_not_found' };
    if (loginMode.localLoginLink) loginMode.localLoginLink.click();

    const username = await waitFor(() => {
      const input = document.querySelector('#pf-login-username-id');
      return visible(input) ? input : null;
    });
    const password = await waitFor(() => {
      const input = document.querySelector('#pf-login-password-id');
      return visible(input) ? input : null;
    });
    if (!username || !password) return { status: 'login_fields_not_found' };

    const setInputValue = (input, value) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    setInputValue(username, 'admin');
    setInputValue(password, passwordValue);
    const submit = [...document.querySelectorAll('button')]
      .find((button) => visible(button) && button.textContent.trim() === 'Log in');
    if (!submit) return { status: 'login_button_not_found' };
    submit.click();

    const signedIn = await waitFor(() => !document.querySelector('#pf-login-password-id'), 20000);
    return { status: signedIn ? 'authenticated' : 'login_not_confirmed' };
  } catch {
    return { status: 'handoff_failed' };
  } finally {
    passwordValue = '';
  }
})()`;
}

function userPath(value: string): string {
  return resolve(process.env['INIT_CWD'] ?? process.cwd(), value);
}

function cleanupDirectory(directory: string): void {
  const candidate = userPath(directory);
  const parent = dirname(candidate);
  if (
    !isAbsolute(candidate) ||
    realpathSync(parent) !== realpathSync(tmpdir()) ||
    !basename(candidate).startsWith(TEMP_PREFIX)
  ) {
    throw new HandoffError('Refusing to clean a path outside the QA handoff directory');
  }
  if (!isPrivateDirectory(candidate, 0o700)) {
    throw new HandoffError('Refusing to clean a handoff directory with unexpected ownership or mode');
  }
  const script = join(candidate, HANDOFF_FILE);
  if (readdirSync(candidate).includes(HANDOFF_FILE)) {
    if (!isPrivateFile(script, 0o600))
      throw new HandoffError('Refusing to clean a handoff script with unexpected ownership or mode');
    unlinkSync(script);
  }
  rmdirSync(candidate);
}

function expireDirectory(directory: string, seconds: number): void {
  if (seconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
  cleanupDirectory(directory);
}

function prepare(repo: string, expectedBranch: string, origin: string, ttlSeconds: number): string {
  const checkout = realpathSync(userPath(repo));
  try {
    if (!lstatSync(join(checkout, 'backend', 'pyproject.toml')).isFile()) throw new Error('not a file');
  } catch {
    throw new HandoffError('The selected checkout does not look like a Syntara worktree');
  }
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], checkout);
  if (branch !== expectedBranch) throw new HandoffError('The current worktree branch does not match the PR branch');
  const localOrigin = validateOrigin(origin);
  const uiPort = resolveUiPort(checkout, expectedBranch);
  if (localOrigin !== `http://localhost:${uiPort}`)
    throw new HandoffError('The UI origin does not match the current syn status');
  const secret = readSecret(join(checkout, 'backend', '.secrets', 'admin-password'));

  const directory = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  try {
    const child = spawn(
      process.execPath,
      ['--import', loaderPath, cliPath, 'login-handoff', '--expire', directory, String(ttlSeconds)],
      { detached: true, stdio: 'ignore', env: process.env },
    );
    child.unref();
  } catch {
    cleanupDirectory(directory);
    throw new HandoffError('Could not start the temporary handoff cleanup');
  }
  const scriptPath = join(directory, HANDOFF_FILE);
  try {
    writeFileSync(scriptPath, loginScript(localOrigin, secret), { mode: 0o600, flag: 'wx', flush: true });
  } catch {
    try {
      cleanupDirectory(directory);
    } catch {
      /* Best-effort cleanup after a failed write. */
    }
    throw new HandoffError('Could not prepare the local browser handoff');
  }
  return scriptPath;
}

const helpText = [
  'Usage:',
  '  qa-run login-handoff --repo <checkout> --expected-branch <branch> --origin <url> [--ttl-seconds 180]',
  '  qa-run login-handoff --cleanup <handoff-directory>',
  '',
  'Prepare a private, one-use browser login script without printing credentials.',
  'Machine-readable results are written as one JSON object to stdout.',
].join('\n');

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`login-handoff: ${error instanceof Error ? error.message : 'invalid arguments'}\n`);
    return 2;
  }
  if (args.kind === 'help') {
    process.stdout.write(`${helpText}\n`);
    return 0;
  }
  try {
    if (args.kind === 'cleanup') {
      cleanupDirectory(args.directory);
      process.stdout.write('handoff_cleaned=true\n');
      return 0;
    }
    if (args.kind === 'expire') {
      expireDirectory(args.directory, args.seconds);
      return 0;
    }
    const scriptPath = prepare(args.repo, args.expectedBranch, args.origin, args.ttlSeconds);
    process.stdout.write(`${JSON.stringify({ source_path: scriptPath, cleanup_directory: dirname(scriptPath) })}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`login-handoff: ${error instanceof Error ? error.message : 'handoff failed'}\n`);
    return 2;
  }
}
