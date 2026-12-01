/** Isolated Playwright session controlled by one JSON command per stdin line. */
import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { classifyScriptPath, isAppOrigin, sanitizeHandoffResult } from './browser-policy.mjs'
import { createRunFileTransfer } from './run-file-transfer.mjs'
import { findLiveViewport, LIVE_VIEWPORTS } from './live-viewports.mjs'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  process.stdout.write('Usage: QA_PLAYWRIGHT_PROJECT=/path/to/project node browser-session.mjs <shared-view-origin> <local-app-origin>\nCommands: goto, snapshot, click, hover, press, fill, fillRepeat, inspectValue, waitFor, resize, wheel, type, download, upload, script, pause, resume, status, mark, capture, videoStart, videoStop, close. Send one JSON object per line.\n')
  process.exit(0)
}
const [serverArg, appArg] = args
const project = process.env.QA_PLAYWRIGHT_PROJECT
if (!serverArg || !appArg || !project) throw new Error('Shared-view origin, local app origin, and QA_PLAYWRIGHT_PROJECT are required')
const server = new URL(serverArg)
const app = new URL(appArg)
if (server.protocol !== 'http:' || server.hostname !== '127.0.0.1' || !['localhost', '127.0.0.1'].includes(app.hostname) || app.protocol !== 'http:') throw new Error('Both origins must be local HTTP URLs')
const stateResponse = await fetch(new URL('/state', server), { signal: AbortSignal.timeout(3000) })
if (!stateResponse.ok) throw new Error('Shared plan state is unavailable')
const { structured, appOrigin } = await stateResponse.json()
if (structured && appOrigin !== app.origin) throw new Error('The browser target differs from the structured QA run origin')

async function record(event) {
  const response = await fetch(new URL('/run/events', server), {
    method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' },
    body: JSON.stringify(event), signal: AbortSignal.timeout(5000)
  })
  const payload = await response.json()
  if (!response.ok) throw new Error(payload.reason ?? `Run event rejected (HTTP ${response.status})`)
  return payload
}

const require = createRequire(join(resolve(project), 'package.json'))
const { chromium } = require('@playwright/test')
let browser
try { browser = await chromium.launch({ channel: 'chrome', headless: true }) }
catch { browser = await chromium.launch({ headless: true }) }
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const page = await context.newPage()
page.setDefaultTimeout(10000)
const runFileTransfer = await createRunFileTransfer()
let running = true
let paused = false
let recording = false
let recordingViewport = null
let frames = []
let message = 'Agent browser ready'
let appliedViewportRequestId = null
const writer = randomUUID()
let overlayEnabled = false
const overlayScript = fileURLToPath(new URL('./agent_input_overlay.js', import.meta.url))
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function publishFrame() {
  if (paused || page.isClosed()) return
  if (page.url() === 'about:blank') return
  ensureAppOrigin()
  await applyRequestedViewport()
  const jpeg = await page.screenshot({ type: 'jpeg', quality: 65, scale: 'css' })
  const viewport = page.viewportSize()
  if (recording && frames.length < 80 && viewport.width === recordingViewport?.width && viewport.height === recordingViewport?.height) frames.push(jpeg)
  const frameUrl = new URL('/live/frame', server)
  frameUrl.searchParams.set('message', message)
  frameUrl.searchParams.set('width', String(viewport.width))
  frameUrl.searchParams.set('height', String(viewport.height))
  if (appliedViewportRequestId) frameUrl.searchParams.set('requestId', appliedViewportRequestId)
  const response = await fetch(frameUrl, {
    method: 'POST', headers: { origin: server.origin, 'content-type': 'image/jpeg' }, body: jpeg
  })
  if (!response.ok) throw new Error(`Live frame rejected with HTTP ${response.status}`)
}

async function applyRequestedViewport() {
  const response = await fetch(new URL('/live/viewport', server), { cache: 'no-store' })
  if (!response.ok) throw new Error(`Live viewport request failed with HTTP ${response.status}`)
  const payload = await response.json()
  if (!payload || typeof payload !== 'object' || !('request' in payload)) throw new Error('Invalid live viewport response')
  const request = payload.request
  if (request === null) return
  if (!request || typeof request !== 'object' || typeof request.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(request.id) || typeof request.preset !== 'string') {
    throw new Error('Invalid live viewport request')
  }
  if (request.id === appliedViewportRequestId) return
  const preset = findLiveViewport(request.preset)
  if (!preset) throw new Error('Unknown live viewport preset')
  ensureAppOrigin()
  await page.setViewportSize({ width: preset.width, height: preset.height })
  appliedViewportRequestId = request.id
  message = `Viewport ${preset.width} by ${preset.height}`
}

let leftAppOrigin = false
function ensureAppOrigin() {
  if (isAppOrigin(page.url(), app.origin)) return
  leftAppOrigin = true
  paused = true
  throw new Error('The browser left the local app origin; the session no longer accepts commands')
}
const frameLoop = (async () => {
  while (running) {
    try { await publishFrame() } catch (error) { process.stderr.write(`Live view: ${error instanceof Error ? error.message : 'frame failed'}\n`) }
    await pause(250)
  }
})()

function targetLocator(command) {
  if (typeof command.selector === 'string' && command.selector) return page.locator(command.selector)
  if (typeof command.role === 'string' && typeof command.name === 'string') return page.getByRole(command.role, { name: command.name, exact: command.exact !== false })
  throw new Error('Supply a selector or an accessible role and name')
}

async function attach(command, name, type, bytes, viewport) {
  const { checkKey, checkId } = command
  const stable = structured && typeof checkId === 'string'
  if ((!stable && (typeof checkKey !== 'string' || !/^\d+-\d+$/.test(checkKey))) || typeof name !== 'string' || name.length < 1 || name.length > 120) throw new Error('Invalid evidence target')
  const url = new URL('/asset', server)
  url.searchParams.set(stable ? 'checkId' : 'check', stable ? checkId : checkKey)
  url.searchParams.set('name', name)
  if (stable) {
    const leg = command.leg === 'backend' ? 'backend' : LIVE_VIEWPORTS.find(preset =>
      preset.width === viewport?.width && preset.height === viewport?.height)?.id
    if (!leg || (command.leg && command.leg !== leg)) throw new Error('Capture dimensions must match the evidence leg')
    url.searchParams.set('leg', leg)
  }
  const response = await fetch(url, { method: 'POST', headers: { origin: server.origin, 'content-type': type }, body: bytes })
  if (!response.ok) throw new Error(`Evidence upload failed with HTTP ${response.status}`)
  return { checkId, checkKey, id: (await response.json()).id, name, bytes: bytes.length }
}

async function overlayPresent() {
  return page.evaluate(() => document.getElementById('qa-agent-input-overlay') !== null)
}

async function restoreOverlay() {
  if (overlayEnabled && !paused && new URL(page.url()).origin === app.origin && !await overlayPresent()) {
    await page.addScriptTag({ path: overlayScript })
  }
}

async function markCheck(command) {
  if (structured) {
    const { checkId, leg, verdict, observation, notRun, evidenceIds = [] } = command
    if (leg !== 'backend' && !notRun) ensureAppOrigin()
    if (notRun && !['blocked', 'needs-human'].includes(verdict)) throw new Error('An unrun leg must be blocked or need human review')
    return record({ type: 'result', checkId, leg, verdict, observation, evidenceIds,
      viewport: leg === 'backend' || notRun ? null : page.viewportSize() })
  }
  if (typeof command.checkKey !== 'string' || !/^\d+-\d+$/.test(command.checkKey) ||
      !['pass', 'fail', 'blocked', 'needs-human'].includes(command.verdict) ||
      typeof command.notes !== 'string' || command.notes.length > 2000 ||
      (command.verdict !== 'pass' && !command.notes.trim())) throw new Error('Invalid check result')
  const read = await fetch(new URL('/state', server))
  if (!read.ok) throw new Error(`Shared plan read failed with HTTP ${read.status}`)
  const current = await read.json()
  const state = { ...current.state, [command.checkKey]: { verdict: command.verdict, notes: command.notes } }
  const saved = await fetch(new URL('/state', server), {
    method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ writer, version: current.version, state, recommendations: current.recommendations })
  })
  if (saved.status === 409) throw new Error('Shared plan changed; inspect and retry this check')
  if (!saved.ok) throw new Error(`Shared plan save failed with HTTP ${saved.status}`)
  const verified = await fetch(new URL('/state', server))
  const after = await verified.json()
  if (after.state?.[command.checkKey]?.verdict !== command.verdict || after.state?.[command.checkKey]?.notes !== command.notes) throw new Error('Shared plan did not retain the check result')
  return { checkKey: command.checkKey, verdict: command.verdict, version: after.version }
}

async function stopVideo(command) {
  if (!recording) throw new Error('No recording is active')
  recording = false
  const captured = frames
  frames = []
  if (captured.length < 2) throw new Error('Recording has too few frames')
  const scratch = await mkdtemp(join(tmpdir(), 'qa-agent-video-'))
  try {
    await Promise.all(captured.map((frame, index) => writeFile(join(scratch, `frame-${String(index).padStart(4, '0')}.jpg`), frame)))
    const output = join(scratch, 'failure.mp4')
    const run = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '4', '-i', 'frame-%04d.jpg', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output], { cwd: scratch, encoding: 'utf8' })
    if (run.status !== 0) throw new Error(`Video encoder failed: ${run.stderr || 'ffmpeg unavailable'}`)
    return attach(command, command.name, 'video/mp4', await readFile(output), recordingViewport)
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

async function handle(command) {
  if (!command || typeof command !== 'object' || typeof command.op !== 'string') throw new Error('Invalid command')
  if (leftAppOrigin && command.op !== 'close') {
    throw new Error('The browser left the local app origin; the session no longer accepts commands')
  }
  // Verify the page origin before any action touches it, including ones that
  // locate a target before acting.
  if (!['close', 'pause'].includes(command.op)) ensureAppOrigin()
  switch (command.op) {
    case 'goto': {
      if (typeof command.url !== 'string') throw new Error('URL is required')
      const target = new URL(command.url, app)
      if (target.origin !== app.origin) throw new Error('Navigation must stay on the local app origin')
      await page.goto(target.toString(), { waitUntil: 'domcontentloaded' })
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Opened ' + target.pathname
      return { url: page.url() }
    }
    case 'snapshot': {
      ensureAppOrigin()
      const body = (await page.locator('body').innerText()).slice(0, 6000)
      let aria = ''
      try { aria = (await page.locator('body').ariaSnapshot()).slice(0, 6000) } catch { /* older Playwright versions may lack ariaSnapshot */ }
      const focus = await page.evaluate(() => ({ tag: document.activeElement?.tagName ?? '', label: document.activeElement?.getAttribute('aria-label') ?? '' }))
      return { url: page.url(), title: await page.title(), body, aria, focus, viewport: page.viewportSize() }
    }
    case 'waitFor': {
      const state = command.state ?? 'visible'
      const timeout = command.timeoutMs ?? 10000
      if (!['visible', 'hidden'].includes(state) || !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 30000) {
        throw new Error('Wait state or timeout is invalid')
      }
      ensureAppOrigin()
      await targetLocator(command).waitFor({ state, timeout })
      await restoreOverlay()
      message = 'Waited for app state'
      return { url: page.url(), state }
    }
    case 'inspectValue': {
      if (command.expectedText !== undefined &&
          (typeof command.expectedText !== 'string' || command.expectedText.length > 16384)) {
        throw new Error('Expected text is invalid or too long')
      }
      ensureAppOrigin()
      const target = targetLocator(command)
      if (!await target.isVisible() || !await target.isEditable()) throw new Error('Target must be a visible editable field')
      const inputType = await target.evaluate(element => {
        if (element instanceof HTMLTextAreaElement) return 'textarea'
        if (element instanceof HTMLInputElement) return element.type
        return ''
      })
      if (!['textarea', 'text', 'search', 'url', 'tel', 'email'].includes(inputType)) {
        throw new Error('Target must be a visible non-secret text field')
      }
      const value = await target.inputValue()
      await restoreOverlay()
      message = 'Inspected editable field length'
      const result = { url: page.url(), characters: value.length }
      if (typeof command.expectedText === 'string') result.matches = value === command.expectedText
      return result
    }
    case 'resize': {
      if (!Number.isSafeInteger(command.width) || command.width < 320 || command.width > 1920 ||
          !Number.isSafeInteger(command.height) || command.height < 240 || command.height > 1200) {
        throw new Error('Viewport dimensions are outside the supported range')
      }
      ensureAppOrigin()
      await page.setViewportSize({ width: command.width, height: command.height })
      await restoreOverlay()
      message = `Resized viewport to ${command.width} by ${command.height}`
      return { url: page.url(), viewport: page.viewportSize() }
    }
    case 'wheel': {
      const deltaX = command.deltaX ?? 0
      const deltaY = command.deltaY ?? 0
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) ||
          Math.abs(deltaX) > 2000 || Math.abs(deltaY) > 2000 || (deltaX === 0 && deltaY === 0)) {
        throw new Error('Wheel deltas are outside the supported range')
      }
      ensureAppOrigin()
      await targetLocator(command).hover()
      await page.mouse.wheel(deltaX, deltaY)
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Scrolled visible app content'
      return { url: page.url(), deltaX, deltaY }
    }
    case 'click': {
      const target = targetLocator(command)
      let responseSummary
      if (command.waitForResponse !== undefined) {
        const wait = command.waitForResponse
        const method = wait?.method
        const path = wait?.path
        const timeout = wait?.timeoutMs ?? 10000
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
            typeof path !== 'string' || !path.startsWith('/api/') || path.includes('?') ||
            path.includes('#') || path.includes('..') || path.length > 300 ||
            !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 30000) {
          throw new Error('Response wait must use an app API path and a bounded method and timeout')
        }
        const [response] = await Promise.all([
          page.waitForResponse(candidate => {
            const url = new URL(candidate.url())
            return url.origin === app.origin && url.pathname === path && candidate.request().method() === method
          }, { timeout }),
          target.click()
        ])
        responseSummary = { method, status: response.status(), ok: response.ok() }
        message = `Clicked target and received HTTP ${response.status()}`
      } else {
        await target.click()
        message = 'Clicked ' + (command.name || command.selector)
      }
      ensureAppOrigin()
      await restoreOverlay()
      return { url: page.url(), ...(responseSummary ? { response: responseSummary } : {}) }
    }
    case 'hover':
      await targetLocator(command).hover()
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Hovered target'
      return { url: page.url() }
    case 'press':
      if (typeof command.key !== 'string') throw new Error('Key is required')
      await page.keyboard.press(command.key)
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Pressed ' + command.key
      return { url: page.url() }
    case 'download': {
      ensureAppOrigin()
      const result = await runFileTransfer.download(page, targetLocator(command))
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Downloaded a file from the app'
      return { url: page.url(), ...result }
    }
    case 'upload': {
      if (typeof command.fileId !== 'string') throw new Error('A fileId from this browser session is required')
      ensureAppOrigin()
      const result = await runFileTransfer.upload(page, targetLocator(command), command.fileId)
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Selected a downloaded file in the app'
      return { url: page.url(), ...result }
    }
    case 'fill':
      if (typeof command.text !== 'string') throw new Error('Text is required')
      await targetLocator(command).fill(command.text)
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Filled field'
      return { url: page.url() }
    case 'fillRepeat': {
      if (typeof command.text !== 'string' || command.text.length < 1 || command.text.length > 256 ||
          !Number.isSafeInteger(command.count) || command.count < 1) throw new Error('Repeated text or count is invalid')
      const characters = command.text.length * command.count
      if (characters > 65536) throw new Error('Repeated text exceeds the 65,536-character limit')
      await targetLocator(command).fill(command.text.repeat(command.count))
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Filled field with repeated text'
      return { url: page.url(), characters }
    }
    case 'type': {
      if (typeof command.text !== 'string' || command.text.length > 5000) throw new Error('Text is missing or too long')
      const target = targetLocator(command)
      await target.click()
      if (command.replace === true) {
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
      }
      await page.keyboard.insertText(command.text)
      ensureAppOrigin()
      await restoreOverlay()
      message = 'Typed text'
      return { url: page.url(), characters: command.text.length }
    }
    case 'script': {
      if (typeof command.path !== 'string') throw new Error('Script path is required')
      ensureAppOrigin()
      const kind = classifyScriptPath(command.path, { overlayScript })
      paused = true
      if (kind === 'overlay') {
        await page.addScriptTag({ path: resolve(command.path) })
        overlayEnabled = true
        message = 'Input overlay ready'
        return { paused: true, script: 'overlay' }
      }
      // The one-use login script resolves with a sanitized status. Await it so
      // no later command, cleanup, or live frame can race the login attempt.
      let evaluated
      let failed = false
      try {
        evaluated = await page.evaluate(await readFile(resolve(command.path), 'utf8'))
      } catch {
        failed = true
      }
      ensureAppOrigin()
      return { paused: true, script: 'login-handoff', handoff: failed ? sanitizeHandoffResult(null) : sanitizeHandoffResult(evaluated) }
    }
    case 'pause': paused = true; return { paused }
    case 'resume': paused = false; await restoreOverlay(); await publishFrame(); return { paused }
    case 'status':
      if (typeof command.message !== 'string' || command.message.length > 160) throw new Error('Status message is invalid')
      message = command.message
      await publishFrame()
      return { message }
    case 'mark': return markCheck(command)
    case 'capture': {
      if (!await overlayPresent()) throw new Error('Add the input overlay after login before capturing evidence')
      const viewport = page.viewportSize()
      const png = await page.screenshot({ type: 'png', scale: 'css' })
      const current = page.viewportSize()
      if (viewport?.width !== current?.width || viewport?.height !== current?.height) throw new Error('Viewport changed while capturing evidence')
      return attach(command, command.name, 'image/png', png, viewport)
    }
    case 'videoStart':
      if (!await overlayPresent()) throw new Error('Add the input overlay after login before recording')
      frames = []
      recordingViewport = page.viewportSize()
      recording = true
      return { recording: true }
    case 'videoStop': return stopVideo(command)
    case 'close': running = false; return { closed: true }
    default: throw new Error('Unknown command')
  }
}

process.stdout.write(`${JSON.stringify({ ready: true, app: app.origin, watch: new URL('/watch', server).toString() })}\n`)
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of input) {
  if (!line.trim()) continue
  let id = null
  let command
  let outcome = 'ok'
  const startedAt = new Date().toISOString()
  const started = performance.now()
  try {
    command = JSON.parse(line)
    id = command?.id ?? null
    const result = await handle(command)
    process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`)
  } catch (error) {
    outcome = error?.name === 'TimeoutError' ? 'timeout' : 'error'
    process.stdout.write(`${JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : 'Command failed' })}\n`)
  }
  if (structured && typeof command?.op === 'string' && /^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(command.op)) {
    try {
      await record({ type: 'timing', phase: ['capture', 'videoStart', 'videoStop'].includes(command.op) ? 'evidence' : 'browser',
        operation: command.op, outcome, startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - started,
        ...(typeof command.checkId === 'string' ? { checkId: command.checkId } : {}),
        ...(typeof command.checkId === 'string' && typeof command.leg === 'string' ? { leg: command.leg } : {}) })
    } catch (error) { process.stderr.write(`Timing not recorded: ${error.message}\n`) }
  }
  if (command?.op === 'close' && outcome === 'ok') break
}
running = false
input.close()
await page.close({ runBeforeUnload: false })
await runFileTransfer.close()
await frameLoop
await context.close()
await browser.close()
