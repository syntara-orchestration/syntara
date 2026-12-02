import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ExpectationsSchema } from '../src/compat-contracts.js';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(packageRoot, 'src/syn-cli.ts');
const launcher = join(packageRoot, '..', '..', 'bin', 'syn');

await test('public launcher exposes the syn command name', () => {
  const result = spawnSync(launcher, ['--help'], { cwd: packageRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: syn /);
  assert.doesNotMatch(result.stdout, /success rate|service objective/i);
});

await test('the local launcher works through a symlink on PATH', async () => {
  const link = join(await mkdtemp(join(tmpdir(), 'syn-launcher-')), 'syn');
  await symlink(launcher, link);
  const result = spawnSync(link, ['--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Usage: syn /);
});

type Checkout = { workerModule: string; composeWorkerModule: string; settingsSource?: string };

/** A minimal syntara-shaped checkout: Compose file, Makefile, and an importable package with a pydantic-like Settings. */
async function checkout(options: Checkout): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'syn-checkout-'));
  const pkg = join(root, 'backend/src/app');
  await mkdir(join(pkg, ...options.workerModule.split('.').slice(1, -1)), { recursive: true });
  await writeFile(join(pkg, '__init__.py'), '');
  let current = pkg;
  for (const part of options.workerModule.split('.').slice(1, -1)) {
    current = join(current, part);
    await writeFile(join(current, '__init__.py'), '');
  }
  await writeFile(join(current, `${options.workerModule.split('.').at(-1) ?? 'worker'}.py`), '');
  await writeFile(
    join(pkg, 'config.py'),
    options.settingsSource ??
      [
        'class _Field:',
        '    validation_alias = None',
        '    alias = None',
        'class Settings:',
        '    model_config = {"env_prefix": "APP_"}',
        '    model_fields = {"db_port": _Field()}',
        '',
      ].join('\n'),
  );
  await writeFile(join(root, 'backend/Makefile'), '_ensure-secrets:\n\ttrue\n');
  await writeFile(
    join(root, 'podman-compose.yml'),
    [
      'services:',
      '  database:',
      '    ports: ["127.0.0.1:${APP_DB_PORT:-5432}:5432"]',
      '  worker:',
      `    command: [python, -m, ${options.composeWorkerModule}]`,
      '    environment:',
      '      - APP_DB_PORT=5432',
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'expectations.json'),
    JSON.stringify({
      schemaVersion: 1,
      tool: 'fixture',
      settingsClass: 'app.config:Settings',
      settingsVariables: ['APP_DB_PORT'],
      composeVariables: ['APP_DB_PORT'],
      composeServices: ['database'],
      modules: [{ name: 'app.worker', composeService: 'worker' }],
      makeTargets: [{ directory: 'backend', target: '_ensure-secrets' }],
      values: [],
      upstreamEnvironment: { services: ['worker'], intentionallyUnset: [] },
    }),
  );
  return root;
}

function run(root: string, python = 'python3') {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      cli,
      'doctor',
      'compat',
      '--repo',
      root,
      '--expectations',
      join(root, 'expectations.json'),
      '--python',
      python,
      '--timeout-ms',
      '5000',
      '--json',
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: join(root, 'backend/src') },
    },
  );
  const parsed: unknown = JSON.parse(result.stdout);
  return { status: result.status, json: parsed };
}

await test('matching checkout exits 0 compatible', async () => {
  const { status, json } = run(await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' }));
  assert.equal(status, 0);
  assert.match(JSON.stringify(json), /"outcome":"compatible","findings":\[\]/);
});

await test('syn pass-through environment does not produce false unset warnings', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  await writeFile(
    join(root, 'podman-compose.yml'),
    readFileSync(join(root, 'podman-compose.yml'), 'utf8').replace(
      '      - APP_DB_PORT=5432',
      '      - APP_DB_PORT=5432\n      - APP_UPSTREAM_ONLY=forwarded',
    ),
  );
  const expectations = ExpectationsSchema.parse(JSON.parse(readFileSync(join(root, 'expectations.json'), 'utf8')));
  expectations.upstreamEnvironment = { ...expectations.upstreamEnvironment, forwardAll: true };
  await writeFile(join(root, 'expectations.json'), JSON.stringify(expectations));
  const { status, json } = run(root);
  assert.equal(status, 0, JSON.stringify(json));
  assert.doesNotMatch(JSON.stringify(json), /upstream-variable-unset/);
});

await test('syn derives host modules from Compose commands', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  const expectations = ExpectationsSchema.parse(JSON.parse(readFileSync(join(root, 'expectations.json'), 'utf8')));
  await writeFile(
    join(root, 'expectations.json'),
    JSON.stringify({ ...expectations, modules: [], moduleServices: ['worker'] }),
  );
  const { status, json } = run(root);
  assert.equal(status, 0, JSON.stringify(json));
});

await test('syn rejects a configured host service with no command', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  await writeFile(
    join(root, 'podman-compose.yml'),
    readFileSync(join(root, 'podman-compose.yml'), 'utf8').replace('    command: [python, -m, app.worker]\n', ''),
  );
  const expectations = ExpectationsSchema.parse(JSON.parse(readFileSync(join(root, 'expectations.json'), 'utf8')));
  await writeFile(
    join(root, 'expectations.json'),
    JSON.stringify({ ...expectations, modules: [], moduleServices: ['worker'] }),
  );
  const { status, json } = run(root);
  assert.equal(status, 2, JSON.stringify(json));
  assert.match(JSON.stringify(json), /host-command-missing/);
});

await test('upstream moved the worker and kept a shim: exits 1 and names the new module', async () => {
  // The 2026-11 syntara change: the old module still imports, but Compose launches the new one.
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.runtime.worker' });
  const { status, json } = run(root);
  assert.equal(status, 1);
  assert.match(JSON.stringify(json), /"kind":"module-superseded".*"upstreamModules":\["app.runtime.worker"\]/);
});

await test('upstream removed the module: exits 2 incompatible', async () => {
  const { status, json } = run(
    await checkout({ workerModule: 'app.runtime.worker', composeWorkerModule: 'app.runtime.worker' }),
  );
  assert.equal(status, 2);
  assert.match(
    JSON.stringify(json),
    /"outcome":"incompatible".*"kind":"module-missing","severity":"breaking","module":"app.worker"/,
  );
});

await test('settings that fail to import exit 3 unknown, never compatible', async () => {
  const { status, json } = run(
    await checkout({
      workerModule: 'app.worker',
      composeWorkerModule: 'app.worker',
      settingsSource: 'raise RuntimeError("needs secrets")\n',
    }),
  );
  assert.equal(status, 3);
  assert.match(JSON.stringify(json), /"reason":"probe-reported-error".*settings-import: RuntimeError: needs secrets/);
});

await test('a hung probe is stopped at the deadline and exits 3 unknown', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  await writeFile(join(root, 'hang.py'), 'import time\ntime.sleep(60)\n');
  const started = Date.now();
  const { status, json } = run(root, `python3 ${join(root, 'hang.py')}`);
  assert.ok(Date.now() - started < 20_000);
  assert.equal(status, 3);
  assert.match(JSON.stringify(json), /"reason":"probe-(timeout|failed)"/);
});

await test('Syn expectations cover variables introduced by the compatibility adapter', () => {
  const expectations = ExpectationsSchema.parse(
    JSON.parse(readFileSync(join(packageRoot, 'expectations/syn.json'), 'utf8')),
  );
  const text = readFileSync(join(packageRoot, 'src/instance-decide.ts'), 'utf8');
  const declared = new Set([
    ...expectations.settingsVariables,
    ...expectations.composeVariables,
    ...expectations.nonSettingsVariables,
  ]);
  const assigned = new Set(
    [...text.matchAll(/["'](APP_[A-Z0-9_]+)["']\s*[,\]]/g)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    ),
  );
  assert.deepEqual([...assigned].filter((name) => !declared.has(name)).sort(), []);
  assert.equal(expectations.tool, 'syn');
});

await test('targets in included makefiles and double-colon rules count as present', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  await mkdir(join(root, 'backend/mk'), { recursive: true });
  await writeFile(join(root, 'backend/Makefile'), 'include mk/*.mk\n-include missing.mk\nall:\n\ttrue\n');
  await writeFile(join(root, 'backend/mk/secrets.mk'), '_ensure-secrets::\n\ttrue\n');
  const { status, json } = run(root);
  assert.equal(status, 0, JSON.stringify(json));
});

await test('a field with a validation alias is read only under the alias', async () => {
  const root = await checkout({
    workerModule: 'app.worker',
    composeWorkerModule: 'app.worker',
    settingsSource: [
      'class _Field:',
      '    validation_alias = "DB_PORT"',
      '    alias = None',
      'class Settings:',
      '    model_config = {"env_prefix": "APP_"}',
      '    model_fields = {"db_port": _Field()}',
      '',
    ].join('\n'),
  });
  const { status, json } = run(root);
  assert.notEqual(status, 0, JSON.stringify(json));
  assert.match(JSON.stringify(json), /APP_DB_PORT/);
});

await test('a failure to gather evidence exits 3 unknown, never 1', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  // A read-only TMPDIR makes the probe's mkdtemp throw. tsx's own cache subdirectory stays writable.
  const readOnly = join(root, 'read-only-tmp');
  await mkdir(join(readOnly, `tsx-${String(process.getuid?.() ?? 0)}`), { recursive: true });
  await chmod(readOnly, 0o555);
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      cli,
      'doctor',
      'compat',
      '--repo',
      root,
      '--expectations',
      join(root, 'expectations.json'),
      '--python',
      'python3',
      '--json',
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: join(root, 'backend/src'), TMPDIR: readOnly },
    },
  );
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /"outcome": "unknown"/);
});

await test('the CLI runs when reached through a symlinked directory', async () => {
  const root = await checkout({ workerModule: 'app.worker', composeWorkerModule: 'app.worker' });
  const link = join(await mkdtemp(join(tmpdir(), 'syn-link-')), 'syn');
  await symlink(packageRoot, link);
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      join(link, 'src/syn-cli.ts'),
      'doctor',
      'compat',
      '--repo',
      root,
      '--expectations',
      join(root, 'expectations.json'),
      '--python',
      'python3',
      '--json',
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: join(root, 'backend/src') },
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /"outcome": "compatible"/);
});
