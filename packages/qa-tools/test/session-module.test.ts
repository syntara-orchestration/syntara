import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { isChromiumModule } from '../src/browser/session.js'

await test('the Playwright module guard accepts the callable test export', () => {
  const module = Object.assign(() => undefined, { chromium: { launch: () => undefined } })
  assert.equal(isChromiumModule(module), true)
})

await test('the Playwright module guard rejects objects without a launcher', () => {
  assert.equal(isChromiumModule({}), false)
  assert.equal(isChromiumModule(null), false)
  assert.equal(isChromiumModule({ chromium: { launch: 'nope' } }), false)
})

await test('repo-relative overlay survives recovery from a browser error page', async () => {
  const project = await mkdtemp(join(tmpdir(), 'qa-browser-recovery-'))
  const messages: string[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/live/frame') {
      const message = url.searchParams.get('message')
      if (message !== null) messages.push(message)
      request.resume()
    }
    response.setHeader('Content-Type', 'application/json')
    response.end(url.pathname === '/live/viewport' ? '{"request":null}' : '{}')
  })
  try {
    const playwright = join(project, 'node_modules', '@playwright', 'test')
    await mkdir(playwright, { recursive: true })
    await writeFile(
      join(playwright, 'index.js'),
      `let url = 'about:blank'
let overlay = false
const page = {
  setDefaultTimeout() {},
  url: () => url,
  isClosed: () => false,
  viewportSize: () => ({ width: 1280, height: 800 }),
  screenshot: async () => Buffer.from('ffd8ff', 'hex'),
  goto: async (target) => {
    url = target.endsWith('/unavailable') ? 'chrome-error://chromewebdata/' : target
    overlay = false
  },
  evaluate: async () => overlay,
  addScriptTag: async ({ path }) => {
    require('node:fs').accessSync(path)
    overlay = true
  },
  close: async () => undefined
}
const context = { newPage: async () => page, close: async () => undefined }
const browser = { newContext: async () => context, close: async () => undefined }
exports.chromium = { launch: async () => browser }
`
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address !== null && typeof address !== 'string')
    const run = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        'src/qa-run-cli.ts',
        'browser',
        `http://127.0.0.1:${String(address.port)}`,
        'http://localhost:5173',
      ],
      {
        cwd: join(import.meta.dirname, '..'),
        env: {
          ...process.env,
          PATH: project,
          INIT_CWD: join(import.meta.dirname, '../../..'),
          QA_PLAYWRIGHT_PROJECT: project,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 10_000,
      }
    )
    const statusMessage = 'Clicked Save… ✅\nReady'
    const pausedMessage = 'Keep the live view paused'
    const commands = [
      { id: 'open', op: 'goto', url: '/' },
      { id: 'overlay', op: 'script', path: '.agents/skills/verify-pr/scripts/agent-input-overlay.js' },
      { id: 'resume', op: 'resume' },
      { id: 'error', op: 'goto', url: '/unavailable' },
      { id: 'recover', op: 'goto', url: '/' },
      { id: 'record', op: 'videoStart' },
      { id: 'status', op: 'status', message: statusMessage },
      { id: 'second-frame', op: 'status', message: 'Second frame' },
      { id: 'stop-video', op: 'videoStop', name: 'recording' },
      { id: 'pause', op: 'pause' },
      { id: 'paused-error', op: 'goto', url: '/unavailable' },
      { id: 'paused-recover', op: 'goto', url: '/' },
      { id: 'paused-status', op: 'status', message: pausedMessage },
      { id: 'close', op: 'close' },
    ]
    let output = ''
    let errors = ''
    run.stdout.setEncoding('utf8').on('data', (data: string) => (output += data))
    run.stderr.setEncoding('utf8').on('data', (data: string) => (errors += data))
    const closed = new Promise<number | null>((resolve, reject) => {
      run.once('error', reject)
      run.once('close', resolve)
    })
    run.stdin.end(commands.map((command) => JSON.stringify(command)).join('\n') + '\n')
    assert.equal(await closed, 0, errors)
    assert.match(output, /"id":"error","ok":false,"error":"The page is on a browser error page/)
    assert.match(
      output,
      /"id":"stop-video","ok":false,"error":"Install ffmpeg and add it to PATH before recording again, or attach screenshots instead/
    )
    for (const id of ['overlay', 'recover', 'record', 'status', 'paused-recover', 'paused-status']) {
      assert.match(output, new RegExp(`"id":"${id}","ok":true`))
    }
    assert.ok(messages.includes(statusMessage))
    assert.ok(!messages.includes(pausedMessage))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(project, { force: true, recursive: true })
  }
})
