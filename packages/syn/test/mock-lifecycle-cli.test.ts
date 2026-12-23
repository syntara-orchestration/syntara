import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { z } from 'zod'
import { InstanceRecordSchema, JournalEventSchema, MAX_SLOTS } from '../src/instance-contracts.js'
import { instanceId, instanceNames, slotPorts } from '../src/instance-decide.js'
import { portOpen } from '../src/process-adapters.js'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const cli = join(packageRoot, 'src/syn-cli.ts')
const statusSchema = z.array(z.object({ record: InstanceRecordSchema, up: z.boolean() }))

async function fixture(): Promise<{ readonly repo: string; readonly state: string }> {
  const root = await mkdtemp(join(packageRoot, '.tmp-mock-lifecycle-'))
  await mkdir(join(root, 'backend'), { recursive: true })
  await mkdir(join(root, 'frontend/packages/syntara-mock-api'), { recursive: true })
  await mkdir(join(root, 'frontend/packages/syntara-ui'), { recursive: true })
  await writeFile(join(root, 'backend/pyproject.toml'), '[project]\nname = "fixture"\n')
  await writeFile(join(root, 'podman-compose.yml'), 'services: {}\n')
  const frontend = { name: 'fixture', version: '1.0.0', scripts: { postinstall: 'node ../install-vite.mjs' } }
  await writeFile(join(root, 'frontend/package.json'), JSON.stringify(frontend))
  await writeFile(
    join(root, 'frontend/package-lock.json'),
    JSON.stringify({ name: frontend.name, version: frontend.version, lockfileVersion: 3, packages: { '': frontend } })
  )
  await writeFile(
    join(root, 'frontend/packages/syntara-mock-api/package.json'),
    JSON.stringify({ name: 'fixture-mock-api', scripts: { start: 'node ../../../server.mjs' } })
  )

  const server = join(root, 'server.mjs')
  await writeFile(
    server,
    [
      '#!/usr/bin/env node',
      "import http from 'node:http';",
      "const server = http.createServer((_request, response) => { response.writeHead(200); response.end('ok'); });",
      "server.listen(Number(process.env.PORT ?? process.argv[3]), '127.0.0.1');",
      "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
      '',
    ].join('\n'),
    { mode: 0o755 }
  )
  await writeFile(
    join(root, 'install-vite.mjs'),
    [
      "import { mkdir, symlink } from 'node:fs/promises';",
      "await mkdir('node_modules/.bin', { recursive: true });",
      "await symlink('../../../server.mjs', 'node_modules/.bin/vite');",
      '',
    ].join('\n')
  )
  await mkdir(join(root, 'bin'))
  const git = join(root, 'bin/git')
  await writeFile(
    git,
    [
      '#!/bin/sh',
      'if [ "$1" = "rev-parse" ] && [ "$2" = "--abbrev-ref" ] && [ "$3" = "HEAD" ]; then printf "fixture\\n"; exit 0; fi',
      'exit 1',
      '',
    ].join('\n')
  )
  await chmod(git, 0o755)
  await writeFile(
    join(root, 'bin/podman'),
    ['#!/bin/sh', 'if [ "$1" = machine ] && [ "$2" = list ]; then printf "[]"; exit 0; fi', 'exit 1', ''].join('\n'),
    { mode: 0o755 }
  )
  return { repo: root, state: join(root, 'state') }
}

function runCli(repo: string, state: string, args: readonly string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], {
    cwd: packageRoot,
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      PATH: `${join(repo, 'bin')}:${process.env['PATH'] ?? ''}`,
      SYN_STATE_DIR: state,
      npm_config_cache: join(repo, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_ignore_scripts: 'false',
    },
  })
}

await test('public mock start, restart and stop preserve the saved mock mode', async () => {
  const input = await fixture()
  const id = instanceId(input.repo)
  let slot = 0
  for (; slot < MAX_SLOTS; slot += 1) {
    const ports = slotPorts(slot)
    if (!(await portOpen(ports.mock)) && !(await portOpen(ports.ui))) break
  }
  assert.ok(slot < MAX_SLOTS, 'a free mock and UI port should be available for the fixture')
  const names = instanceNames(id, 0)
  await mkdir(join(input.state, 'instances'), { recursive: true })
  const recordPath = join(input.state, 'instances', `${id}.json`)
  await writeFile(
    recordPath,
    JSON.stringify({
      schemaVersion: 2,
      id,
      branch: 'fixture',
      worktree: input.repo,
      mode: 'full',
      options: { storybook: false, mcp: false },
      slot,
      generation: 0,
      ports: slotPorts(slot),
      names,
      connection: 'recorded-machine',
      state: 'stopped',
      processes: {},
      updatedAt: new Date().toISOString(),
      lastError: null,
    })
  )
  let stopped = false
  try {
    const start = runCli(input.repo, input.state, ['start', '--repo', input.repo, '--mode', 'mock'])
    assert.equal(start.status, 0, start.stdout + start.stderr)
    assert.match(start.stdout, /instance [0-9a-f]{10} \(.*?, mock\) is up/)

    const restarted = runCli(input.repo, input.state, ['restart', '--repo', input.repo])
    assert.equal(restarted.status, 0, restarted.stdout + restarted.stderr)
    assert.match(restarted.stdout, /\(.*?, mock\) is up/)

    const status = runCli(input.repo, input.state, ['status', '--json'])
    assert.equal(status.status, 0, status.stdout + status.stderr)
    const records = statusSchema.parse(JSON.parse(status.stdout))
    assert.equal(records.length, 1)
    const active = records[0]
    assert.ok(active !== undefined)
    assert.equal(active.record.mode, 'mock')
    assert.equal(active.record.state, 'running')
    assert.equal(active.up, true)

    const stop = runCli(input.repo, input.state, ['stop', '--repo', input.repo])
    assert.equal(stop.status, 0, stop.stdout + stop.stderr)
    stopped = true
    const record = InstanceRecordSchema.parse(JSON.parse(await readFile(recordPath, 'utf8')))
    assert.equal(record.mode, 'mock')
    assert.deepEqual(record.databaseResources, [{ connection: 'recorded-machine', name: names.database }])
    assert.equal(record.redisConnection, 'recorded-machine')
    assert.equal(record.state, 'stopped')
    assert.deepEqual(record.processes, {})
    const journal = (await readFile(join(input.state, 'journal.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JournalEventSchema.parse(JSON.parse(line)))
    assert.deepEqual(
      journal.map(({ operation, outcome }) => [operation, outcome]),
      [
        ['start', 'ok'],
        ['restart', 'ok'],
        ['stop', 'ok'],
      ]
    )
  } finally {
    if (!stopped && existsSync(recordPath)) {
      const cleanup = runCli(input.repo, input.state, ['stop', '--repo', input.repo])
      assert.equal(cleanup.status, 0, `fixture cleanup failed for ${input.repo}: ${cleanup.stdout}${cleanup.stderr}`)
    }
    await rm(input.repo, { recursive: true, force: true })
  }
})
