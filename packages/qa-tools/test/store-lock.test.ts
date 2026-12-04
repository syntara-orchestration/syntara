import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acquireWriterLock } from '../src/qa-run/store.js'

await test('a stale legacy PID marker is cleared and the SQLite lock is released', async () => {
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

await test('a non-regular legacy marker is rejected without opening it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-nonfile-'))
  const lock = join(directory, 'writer.lock')
  try {
    await mkdir(lock)
    await assert.rejects(acquireWriterLock(lock, 100), /not a regular file/)
    assert.equal(existsSync(lock), true)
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

await test('a replaced stale marker is not removed while another writer owns SQLite', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-replaced-'))
  const lock = join(directory, 'writer.lock')
  const finished = spawnSync(process.execPath, ['-e', ''])
  assert.equal(finished.status, 0)
  try {
    writeFileSync(lock, String(finished.pid), { mode: 0o600 })
    const release = await acquireWriterLock(lock)
    writeFileSync(lock, String(finished.pid), { mode: 0o600 })
    const contender = `import { acquireWriterLock } from './src/qa-run/store.ts';
try { const release = await acquireWriterLock(process.argv[1], 150); release(); process.stdout.write('acquired'); }
catch { process.stdout.write('busy'); }`
    const blocked = spawnSync(process.execPath, ['--import', 'tsx', '-e', contender, lock], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    assert.equal(blocked.status, 0, blocked.stderr)
    assert.equal(blocked.stdout, 'busy')
    assert.equal(readFileSync(lock, 'utf8').trim(), String(finished.pid))
    release()

    const reclaimed = await acquireWriterLock(lock)
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid))
    reclaimed()
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('a process crash releases its SQLite writer lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-crash-'))
  const lock = join(directory, 'writer.lock')
  const holder = `import { acquireWriterLock } from './src/qa-run/store.ts';
await acquireWriterLock(process.argv[1]);
process.stdout.write('locked\\n', () => process.kill(process.pid, 'SIGKILL'));`
  try {
    const crashed = spawnSync(process.execPath, ['--import', 'tsx', '-e', holder, lock], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr)
    assert.equal(crashed.stdout, 'locked\n')

    const release = await acquireWriterLock(lock)
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid))
    release()
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('an unrelated listener on the former lock port does not block acquisition', async () => {
  let directory: string | undefined
  let lock: string | undefined
  let port: number | undefined
  let server: ReturnType<typeof createServer> | undefined
  try {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      directory = await mkdtemp(join(tmpdir(), 'qa-store-lock-port-'))
      lock = join(realpathSync(directory), 'writer.lock')
      const hash = Number.parseInt(createHash('sha256').update(lock).digest('hex').slice(0, 8), 16)
      port = 45_000 + (hash % 10_000)
      const candidatePort = port
      const candidateServer = createServer()
      server = candidateServer
      const listening = await new Promise<boolean>((resolve, reject) => {
        candidateServer.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRINUSE') resolve(false)
          else reject(error)
        })
        candidateServer.listen({ host: '127.0.0.1', port: candidatePort, exclusive: true }, () => resolve(true))
      })
      if (listening) break
      await rm(directory, { force: true, recursive: true })
      directory = undefined
      lock = undefined
      server = undefined
      port = undefined
    }
    assert.ok(directory !== undefined && lock !== undefined && port !== undefined && server !== undefined)
    const release = await acquireWriterLock(lock)
    assert.equal(readFileSync(lock, 'utf8').trim(), String(process.pid))
    release()
  } finally {
    if (server !== undefined && server.listening) {
      const listeningServer = server
      await new Promise<void>((resolve) => listeningServer.close(() => resolve()))
    }
    if (directory !== undefined) await rm(directory, { force: true, recursive: true })
  }
})
