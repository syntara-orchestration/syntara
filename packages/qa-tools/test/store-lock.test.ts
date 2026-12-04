import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { acquireWriterLock } from '../src/qa-run/store.js'

async function lockDirectory(prefix: string): Promise<{ readonly directory: string; readonly lock: string }> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  return { directory, lock: join(realpathSync(directory), 'writer.lock') }
}

await test('concurrent writers cannot both acquire the same run lock', async () => {
  const { directory, lock } = await lockDirectory('qa-store-lock-race-')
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
    assert.equal(existsSync(`${lock}.sqlite`), true)
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

await test('a process crash releases its SQLite writer lock', async () => {
  const { directory, lock } = await lockDirectory('qa-store-lock-crash-')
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
    assert.equal(existsSync(`${lock}.sqlite`), true)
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
      const fixture = await lockDirectory('qa-store-lock-port-')
      directory = fixture.directory
      lock = fixture.lock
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
    assert.equal(existsSync(`${lock}.sqlite`), true)
    release()
  } finally {
    if (server !== undefined && server.listening) {
      const listeningServer = server
      await new Promise<void>((resolve) => listeningServer.close(() => resolve()))
    }
    if (directory !== undefined) await rm(directory, { force: true, recursive: true })
  }
})
