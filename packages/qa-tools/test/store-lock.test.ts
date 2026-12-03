import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acquireWriterLock } from '../src/qa-run/store.js'

await test('a stale legacy PID lock is cleared and the kernel lock is released', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-'))
  const lock = join(directory, 'writer.lock')
  try {
    const finished = spawnSync(process.execPath, ['-e', ''])
    assert.equal(finished.status, 0)
    writeFileSync(lock, String(finished.pid), { mode: 0o600 })
    const release = await acquireWriterLock(lock)
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid))
    release()
    assert.equal(existsSync(lock), false)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('a lock held by a live process is refused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-live-'))
  const lock = join(directory, 'writer.lock')
  try {
    writeFileSync(lock, String(process.pid), { mode: 0o600 })
    await assert.rejects(acquireWriterLock(lock, 100), /locked by a legacy process/)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('an empty or corrupt legacy lock is treated as stale', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-corrupt-'))
  const lock = join(directory, 'writer.lock')
  try {
    writeFileSync(lock, 'not-a-pid', { mode: 0o600 })
    const release = await acquireWriterLock(lock)
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid))
    release()
    assert.equal(existsSync(lock), false)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('concurrent writers cannot both acquire the same run lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-race-'))
  const lock = join(directory, 'writer.lock')
  const contender = `import { acquireWriterLock } from './src/qa-run/store.ts';
try { const release = await acquireWriterLock(process.argv[1], 200); release(); process.stdout.write('acquired'); }
catch { process.stdout.write('busy'); }`
  try {
    const release = await acquireWriterLock(lock)
    const blocked = spawnSync(process.execPath, ['--import', 'tsx', '-e', contender, lock], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    assert.equal(blocked.status, 0, blocked.stderr)
    assert.equal(blocked.stdout, 'busy')
    release()
    const acquired = spawnSync(process.execPath, ['--import', 'tsx', '-e', contender, lock], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    assert.equal(acquired.status, 0, acquired.stderr)
    assert.equal(acquired.stdout, 'acquired')
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})
