import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const loader = join(packageRoot, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
const qaRunCli = join(packageRoot, 'src/qa-run-cli.ts');

type JsonRecord = Record<string, unknown>;

function requireRecord(value: unknown): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Expected a JSON object');
  return Object.fromEntries(Object.entries(value));
}

await test('prepares a private login handoff and cleans it up', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa-login-handoff-test-'));
  const checkout = join(root, 'checkout');
  const backend = join(checkout, 'backend');
  const secrets = join(backend, '.secrets');
  const bin = join(root, 'bin');
  await mkdir(secrets, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(backend, 'pyproject.toml'), '[project]\nname = "fixture"\n', 'utf8');
  await writeFile(join(secrets, 'admin-password'), 'fixture-password\n', { mode: 0o644 });
  await chmod(secrets, 0o700);
  spawnSync('git', ['init', '-q'], { cwd: checkout });
  spawnSync('git', ['checkout', '-q', '-b', 'feature/login'], { cwd: checkout });
  spawnSync(
    'git',
    ['-c', 'user.email=qa@example.test', '-c', 'user.name=QA', 'commit', '--allow-empty', '-q', '-m', 'init'],
    { cwd: checkout },
  );

  const fakeSyn = join(bin, 'syn');
  const statuses = [
    {
      record: {
        id: '0123456789',
        branch: 'feature/login',
        worktree: checkout,
        mode: 'full',
        state: 'running',
        ports: { api: 5274, ui: 5273, redis: 5275, mock: 5276, storybook: 5277 },
        names: {
          database: 'syn_0123456789_g0',
          namespace: 'syn-0123456789-g0',
          bucket: 'syn-0123456789-g0',
          redis: 'syn-0123456789-redis',
        },
      },
      processes: [
        { name: 'ui', alive: true },
        { name: 'api', alive: true },
      ],
    },
  ];
  await writeFile(fakeSyn, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(statuses)}\nJSON\n`, { mode: 0o755 });

  try {
    const prepared = spawnSync(
      process.execPath,
      [
        '--import',
        loader,
        qaRunCli,
        'login-handoff',
        '--repo',
        checkout,
        '--expected-branch',
        'feature/login',
        '--origin',
        'http://localhost:5273',
        '--ttl-seconds',
        '30',
      ],
      { encoding: 'utf8', env: { ...process.env, SYN_BIN: fakeSyn } },
    );
    assert.equal(prepared.status, 0, prepared.stderr);
    const result = requireRecord(JSON.parse(prepared.stdout));
    const sourcePath = result['source_path'];
    const cleanupDirectory = result['cleanup_directory'];
    assert.equal(typeof sourcePath, 'string');
    assert.equal(typeof cleanupDirectory, 'string');
    if (typeof sourcePath !== 'string' || typeof cleanupDirectory !== 'string')
      throw new Error('Missing handoff paths');
    assert.match(cleanupDirectory, /syn-qa-login-/);
    assert.equal((await stat(cleanupDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(sourcePath)).mode & 0o777, 0o600);
    assert.equal(existsSync(sourcePath), true);
    assert.equal(prepared.stdout.includes('fixture-password'), false);

    const cleaned = spawnSync(
      process.execPath,
      ['--import', loader, qaRunCli, 'login-handoff', '--cleanup', cleanupDirectory],
      { encoding: 'utf8' },
    );
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.equal(cleaned.stdout.trim(), 'handoff_cleaned=true');
    assert.equal(existsSync(cleanupDirectory), false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

await test('refuses a UI origin that does not match syn status', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qa-login-origin-test-'));
  const checkout = join(root, 'checkout');
  const backend = join(checkout, 'backend');
  const secrets = join(backend, '.secrets');
  const bin = join(root, 'bin');
  await mkdir(secrets, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(backend, 'pyproject.toml'), '[project]\nname = "fixture"\n', 'utf8');
  await writeFile(join(secrets, 'admin-password'), 'fixture-password\n', { mode: 0o644 });
  await chmod(secrets, 0o700);
  spawnSync('git', ['init', '-q'], { cwd: checkout });
  spawnSync('git', ['checkout', '-q', '-b', 'feature/login'], { cwd: checkout });
  spawnSync(
    'git',
    ['-c', 'user.email=qa@example.test', '-c', 'user.name=QA', 'commit', '--allow-empty', '-q', '-m', 'init'],
    { cwd: checkout },
  );
  const fakeSyn = join(bin, 'syn');
  const statuses = [
    {
      record: {
        id: '0123456789',
        branch: 'feature/login',
        worktree: checkout,
        mode: 'full',
        state: 'running',
        ports: { api: 5274, ui: 5273, redis: 5275, mock: 5276, storybook: 5277 },
        names: { database: 'syn_0123456789_g0' },
      },
      processes: [
        { name: 'ui', alive: true },
        { name: 'api', alive: true },
      ],
    },
  ];
  await writeFile(fakeSyn, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(statuses)}\nJSON\n`, { mode: 0o755 });

  try {
    const prepared = spawnSync(
      process.execPath,
      [
        '--import',
        loader,
        qaRunCli,
        'login-handoff',
        '--repo',
        checkout,
        '--expected-branch',
        'feature/login',
        '--origin',
        'http://localhost:9999',
        '--ttl-seconds',
        '30',
      ],
      { encoding: 'utf8', env: { ...process.env, SYN_BIN: fakeSyn } },
    );
    assert.equal(prepared.status, 2);
    assert.match(prepared.stderr, /does not match the current syn status/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
