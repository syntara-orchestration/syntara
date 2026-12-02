import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { instanceId, instanceNames, slotPorts } from '../src/instance-decide.js';
import { GenerationSchema, InstanceRecordSchema, JournalEventSchema } from '../src/instance-contracts.js';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cli = join(packageRoot, 'src/syn-cli.ts');

type DatabaseMode = 'missing' | 'running' | 'stays-after-drop';

async function fixture(): Promise<{
  readonly repo: string;
  readonly state: string;
  readonly podmanLog: string;
  readonly id: string;
}> {
  const root = await mkdtemp(join(packageRoot, '.tmp-lifecycle-'));
  await mkdir(join(root, 'backend'), { recursive: true });
  await writeFile(join(root, 'backend/pyproject.toml'), '[project]\nname = "fixture"\n');
  await writeFile(join(root, 'podman-compose.yml'), 'services: {}\n');
  const state = join(root, 'state');
  const id = instanceId(root);
  await mkdir(join(state, 'instances'), { recursive: true });
  await writeFile(
    join(state, 'instances', `${id}.json`),
    JSON.stringify({
      schemaVersion: 2,
      id,
      branch: null,
      worktree: root,
      mode: 'full',
      options: { storybook: false, mcp: false },
      slot: 0,
      generation: 0,
      ports: slotPorts(0),
      names: instanceNames(id, 0),
      connection: 'recorded-machine',
      state: 'running',
      processes: {},
      updatedAt: new Date().toISOString(),
      lastError: null,
    }),
  );
  const bin = join(root, 'bin');
  await mkdir(bin);
  const podmanLog = join(root, 'podman.log');
  await writeFile(
    join(bin, 'podman'),
    [
      '#!/bin/sh',
      'echo "$*" >> "$PODMAN_LOG"',
      'if [ "$1" = machine ] && [ "$2" = list ]; then',
      '  printf \'[{"Name":"%s","Default":true,"Running":true}]\' "$PODMAN_MACHINE"',
      '  exit 0',
      'fi',
      'if [ "$1" = --connection ] && [ "$3" = container ] && [ "$4" = inspect ]; then',
      '  if [ "$PODMAN_DATABASE" = missing ]; then printf "[]"; exit 0; fi',
      '  printf \'[{"State":{"Running":true},"Config":{"Labels":{"syn.owner":"shared"}}}]\'',
      '  exit 0',
      'fi',
      'if [ "$1" = --connection ] && [ "$3" = exec ]; then',
      '  case "$*" in',
      '    *"DROP DATABASE"*) exit 0 ;;',
      '    *"SELECT 1 FROM pg_database"*) [ "$PODMAN_DATABASE" = stays-after-drop ] && printf "1"; exit 0 ;;',
      '  esac',
      'fi',
      'if [ "$1" = --connection ] && [ "$3" = rm ]; then exit 0; fi',
      'exit 1',
      '',
    ].join('\n'),
  );
  await chmod(join(bin, 'podman'), 0o755);
  return { repo: root, state, podmanLog, id };
}

await test('stop fails closed when the recorded Podman connection is not running', async () => {
  const input = await fixture();
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'stop', '--instance', input.id], {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${join(input.repo, 'bin')}:${process.env['PATH'] ?? ''}`,
        SYN_STATE_DIR: input.state,
        PODMAN_MACHINE: 'other-machine',
        PODMAN_DATABASE: 'missing',
        PODMAN_LOG: input.podmanLog,
      },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /recorded Podman connection recorded-machine is unavailable/);
    const record = InstanceRecordSchema.parse(
      JSON.parse(await readFile(join(input.state, 'instances', `${instanceId(input.repo)}.json`), 'utf8')),
    );
    assert.equal(record.state, 'running', 'ownership record must remain for a later cleanup attempt');
    const journal = (await readFile(join(input.state, 'journal.jsonl'), 'utf8')).trim();
    assert.match(journal, /"operation":"stop".*"outcome":"failed"/);
    assert.doesNotMatch(await readFile(input.podmanLog, 'utf8'), /rm -f/);
  } finally {
    await rm(input.repo, { recursive: true, force: true });
  }
});

await test('stop rejects a full-mode record without a recorded Podman connection', async () => {
  const input = await fixture();
  try {
    const path = join(input.state, 'instances', `${input.id}.json`);
    const validRecord = InstanceRecordSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    const invalidRecord = { ...validRecord, connection: null };
    assert.equal(InstanceRecordSchema.safeParse(invalidRecord).success, false);
    await writeFile(path, JSON.stringify(invalidRecord));

    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'stop', '--repo', input.repo], {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${join(input.repo, 'bin')}:${process.env['PATH'] ?? ''}`,
        SYN_STATE_DIR: input.state,
        PODMAN_MACHINE: 'recorded-machine',
        PODMAN_DATABASE: 'missing',
        PODMAN_LOG: input.podmanLog,
      },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /instance record .* is invalid/);
    assert.deepEqual(
      JSON.parse(await readFile(path, 'utf8')),
      invalidRecord,
      'the invalid ownership record must remain for inspection',
    );
    await assert.rejects(
      readFile(input.podmanLog),
      { code: 'ENOENT' },
      'no Redis removal may be attempted without a recorded connection',
    );
  } finally {
    await rm(input.repo, { recursive: true, force: true });
  }
});

async function assertDestroyFailure(database: DatabaseMode, expected: RegExp): Promise<void> {
  const input = await fixture();
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'destroy', '--instance', input.id], {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${join(input.repo, 'bin')}:${process.env['PATH'] ?? ''}`,
        SYN_STATE_DIR: input.state,
        PODMAN_MACHINE: 'recorded-machine',
        PODMAN_DATABASE: database,
        PODMAN_LOG: input.podmanLog,
      },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, expected);
    const record = InstanceRecordSchema.parse(
      JSON.parse(await readFile(join(input.state, 'instances', `${input.id}.json`), 'utf8')),
    );
    assert.equal(record.state, 'stopped', 'destroy must preserve the stopped ownership record after cleanup failure');
    assert.equal(record.generation, 0);
    const journal = JournalEventSchema.parse(JSON.parse(await readFile(join(input.state, 'journal.jsonl'), 'utf8')));
    assert.equal(journal.operation, 'destroy');
    assert.equal(journal.outcome, 'failed');
    await assert.rejects(
      readFile(join(input.state, 'generations', `${input.id}.json`)),
      { code: 'ENOENT' },
      'generation must not advance',
    );
  } finally {
    await rm(input.repo, { recursive: true, force: true });
  }
}

await test('destroy preserves a stopped record when the shared database is unavailable', async () => {
  await assertDestroyFailure('missing', /shared database is not running/);
});

await test('destroy verifies database removal before deleting the instance record', async () => {
  await assertDestroyFailure('stays-after-drop', /could not verify removal/);
});

await test('destroy retires the record after verifying database removal', async () => {
  const input = await fixture();
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'destroy', '--instance', input.id], {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${join(input.repo, 'bin')}:${process.env['PATH'] ?? ''}`,
        SYN_STATE_DIR: input.state,
        PODMAN_MACHINE: 'recorded-machine',
        PODMAN_DATABASE: 'running',
        PODMAN_LOG: input.podmanLog,
      },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /destroyed \(database dropped\)/);
    await assert.rejects(readFile(join(input.state, 'instances', `${input.id}.json`)), { code: 'ENOENT' });
    const generation = GenerationSchema.parse(
      JSON.parse(await readFile(join(input.state, 'generations', `${input.id}.json`), 'utf8')),
    );
    assert.equal(generation.generation, 1);
    const journal = JournalEventSchema.parse(JSON.parse(await readFile(join(input.state, 'journal.jsonl'), 'utf8')));
    assert.equal(journal.operation, 'destroy');
    assert.equal(journal.outcome, 'ok');
    const commands = await readFile(input.podmanLog, 'utf8');
    assert.match(commands, /--connection recorded-machine rm -f --ignore/);
    assert.match(commands, /--connection recorded-machine exec .* DROP DATABASE/);
    assert.match(commands, /--connection recorded-machine exec .* SELECT 1 FROM pg_database/);
  } finally {
    await rm(input.repo, { recursive: true, force: true });
  }
});
