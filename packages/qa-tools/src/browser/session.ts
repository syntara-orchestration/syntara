/** Isolated Playwright session controlled by one JSON command per stdin line. */
import { performance } from 'node:perf_hooks'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { BrowserCommandSchema } from './protocol.js'
import type { BrowserCommand, BrowserReply } from './protocol.js'
import { replyId } from './protocol.js'
import { classifyScriptPath, isAppOrigin, isRecoverableNavigationError, sanitizeHandoffResult } from './policy.js'
import { createRunFileTransfer } from './file-transfer.js'
import { overlayScriptPath } from './overlay.js'
import { findLiveViewport, LIVE_VIEWPORTS } from './viewports.js'

type Dimensions = { readonly width: number; readonly height: number }
type ResponseLike = { url(): string; status(): number; ok(): boolean; request(): { method(): string } }
type Locator = {
  innerText(): Promise<string>
  ariaSnapshot(): Promise<string>
  isVisible(): Promise<boolean>
  isEditable(): Promise<boolean>
  inputValue(): Promise<string>
  waitFor(options: { state: 'visible' | 'hidden'; timeout: number }): Promise<void>
  hover(): Promise<void>
  click(): Promise<void>
  fill(text: string): Promise<void>
  evaluate<T>(fn: (element: HTMLElement) => T): Promise<T>
}
type Page = {
  url(): string
  isClosed(): boolean
  setDefaultTimeout(ms: number): void
  viewportSize(): Dimensions | null
  screenshot(options: { type: 'jpeg'; quality: number; scale: 'css' } | { type: 'png'; scale: 'css' }): Promise<Buffer>
  setViewportSize(size: Dimensions): Promise<void>
  locator(selector: string): Locator
  getByRole(role: string, options: { name: string; exact: boolean }): Locator
  goto(url: string, options: { waitUntil: 'domcontentloaded' }): Promise<unknown>
  title(): Promise<string>
  evaluate<T>(expression: string): Promise<T>
  evaluate<T>(fn: () => T): Promise<T>
  addScriptTag(options: { path: string }): Promise<unknown>
  waitForResponse(predicate: (response: ResponseLike) => boolean, options: { timeout: number }): Promise<ResponseLike>
  waitForEvent(event: 'download' | 'filechooser', options: { timeout: number }): Promise<unknown>
  mouse: { wheel(deltaX: number, deltaY: number): Promise<void> }
  keyboard: { press(key: string): Promise<void>; insertText(text: string): Promise<void> }
  close(options?: { runBeforeUnload?: boolean }): Promise<void>
}
type Context = { newPage(): Promise<Page>; close(): Promise<void> }
type Browser = { newContext(options: { viewport: Dimensions }): Promise<Context>; close(): Promise<void> }
type Chromium = { launch(options: { channel?: string; headless: boolean }): Promise<Browser> }

type TargetCommand = {
  selector?: string | undefined
  role?: string | undefined
  name?: string | undefined
  exact?: boolean | undefined
}
type AttachCommand = {
  checkId?: string | undefined
  checkKey?: string | undefined
  leg?: string | undefined
  name?: string | undefined
}
type MarkCommand = Extract<BrowserCommand, { op: 'mark' }>
type VideoStopCommand = Extract<BrowserCommand, { op: 'videoStop' }>

function isRecord(value: unknown): value is Record<string, unknown> {
  // @playwright/test exports a callable test function with properties.
  return (typeof value === 'object' || typeof value === 'function') && value !== null && !Array.isArray(value)
}

export function isChromiumModule(value: unknown): value is { chromium: Chromium } {
  if (!isRecord(value)) return false
  const chromium = value['chromium']
  return isRecord(chromium) && typeof chromium['launch'] === 'function'
}

function requireProjectModule(project: string): unknown {
  const require = createRequire(join(resolve(process.env['INIT_CWD'] ?? process.cwd(), project), 'package.json'))
  return require('@playwright/test')
}

const usage =
  'Usage: qa-run browser <shared-view-origin> <local-app-origin>\n' +
  'Commands: goto, snapshot, click, hover, press, fill, fillRepeat, inspectValue, waitFor, resize, wheel, type, download, upload, script, pause, resume, status, mark, capture, videoStart, videoStop, close. Send one JSON object per line.\n'

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = argv
  if (args.includes('--help')) {
    process.stdout.write(usage)
    return
  }
  const serverArg = args[0]
  const appArg = args[1]
  const project = process.env['QA_PLAYWRIGHT_PROJECT']
  if (serverArg === undefined || appArg === undefined || project === undefined || project.length === 0) {
    throw new Error('Shared-view origin, local app origin, and QA_PLAYWRIGHT_PROJECT are required')
  }
  const server = new URL(serverArg)
  const app = new URL(appArg)
  if (
    server.protocol !== 'http:' ||
    server.hostname !== '127.0.0.1' ||
    !['localhost', '127.0.0.1'].includes(app.hostname) ||
    app.protocol !== 'http:'
  ) {
    throw new Error('Both origins must be local HTTP URLs')
  }
  const stateResponse = await fetch(new URL('/state', server), { signal: AbortSignal.timeout(3000) })
  if (!stateResponse.ok) throw new Error('Shared plan state is unavailable')
  const statePayload: unknown = await stateResponse.json()
  const structured = isRecord(statePayload) && statePayload['structured'] === true
  const appOrigin =
    isRecord(statePayload) && typeof statePayload['appOrigin'] === 'string' ? statePayload['appOrigin'] : ''
  if (structured && appOrigin !== app.origin)
    throw new Error('The browser target differs from the structured QA run origin')

  async function record(event: unknown): Promise<unknown> {
    const response = await fetch(new URL('/run/events', server), {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(5000),
    })
    const payload: unknown = await response.json()
    if (!response.ok) {
      const reason =
        isRecord(payload) && typeof payload['reason'] === 'string'
          ? payload['reason']
          : `Run event rejected (HTTP ${response.status})`
      throw new Error(reason)
    }
    return payload
  }

  const module = requireProjectModule(project)
  if (!isChromiumModule(module)) throw new Error('The selected project does not provide @playwright/test')
  const { chromium } = module
  let browser: Browser
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true })
  } catch {
    browser = await chromium.launch({ headless: true })
  }
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  page.setDefaultTimeout(10000)
  const runFileTransfer = await createRunFileTransfer()
  const lifecycle: { running: boolean } = { running: true }
  let paused: boolean = false
  let recording: boolean = false
  let recordingViewport: Dimensions | null = null
  let frames: Buffer[] = []
  let message = 'Agent browser ready'
  const appliedViewport: { id: string | null } = { id: null }
  const writer = randomUUID()
  let overlayEnabled: boolean = false
  const overlayScript = overlayScriptPath()
  const pause = (ms: number): Promise<void> => new Promise((resolvePause) => setTimeout(resolvePause, ms))

  function ensureAppOrigin(): void {
    const url = page.url()
    if (isAppOrigin(url, app.origin)) return
    if (isRecoverableNavigationError(url)) throw new Error('The page is on a browser error page; retry goto to recover')
    paused = true
    leftAppOrigin = true
    throw new Error('The browser left the local app origin; the session no longer accepts commands')
  }
  let leftAppOrigin = false

  function currentViewport(): Dimensions {
    const viewport = page.viewportSize()
    if (viewport === null) throw new Error('The browser viewport is unavailable')
    return viewport
  }

  async function publishFrame(): Promise<void> {
    if (paused || page.isClosed()) return
    if (page.url() === 'about:blank') return
    ensureAppOrigin()
    await applyRequestedViewport()
    const jpeg = await page.screenshot({ type: 'jpeg', quality: 65, scale: 'css' })
    const viewport = currentViewport()
    if (
      recording &&
      recordingViewport !== null &&
      frames.length < 80 &&
      viewport.width === recordingViewport.width &&
      viewport.height === recordingViewport.height
    )
      frames.push(jpeg)
    const frameUrl = new URL('/live/frame', server)
    frameUrl.searchParams.set('width', String(viewport.width))
    frameUrl.searchParams.set('height', String(viewport.height))
    frameUrl.searchParams.set('message', message.slice(0, 160))
    if (appliedViewport.id !== null) frameUrl.searchParams.set('requestId', appliedViewport.id)
    const response = await fetch(frameUrl, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'image/jpeg' },
      body: new Uint8Array(jpeg),
    })
    if (!response.ok) throw new Error(`Live frame rejected with HTTP ${response.status}`)
  }

  async function applyRequestedViewport(): Promise<void> {
    const response = await fetch(new URL('/live/viewport', server), { cache: 'no-store' })
    if (!response.ok) throw new Error(`Live viewport request failed with HTTP ${response.status}`)
    const payload: unknown = await response.json()
    if (!isRecord(payload) || !('request' in payload)) throw new Error('Invalid live viewport response')
    const request = payload['request']
    if (request === null) return
    if (
      !isRecord(request) ||
      typeof request['id'] !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(request['id']) ||
      typeof request['preset'] !== 'string'
    ) {
      throw new Error('Invalid live viewport request')
    }
    if (request['id'] === appliedViewport.id) return
    const preset = findLiveViewport(request['preset'])
    if (preset === undefined) throw new Error('Unknown live viewport preset')
    ensureAppOrigin()
    await page.setViewportSize({ width: preset.width, height: preset.height })
    Object.assign(appliedViewport, { id: request['id'] })
    message = `Viewport ${preset.width} by ${preset.height}`
  }

  const frameLoop = (async (): Promise<void> => {
    while (lifecycle.running) {
      try {
        await publishFrame()
      } catch (error) {
        process.stderr.write(`Live view: ${error instanceof Error ? error.message : 'frame failed'}\n`)
      }
      await pause(250)
    }
  })()

  function targetLocator(command: TargetCommand): Locator {
    if (typeof command.selector === 'string' && command.selector.length > 0) return page.locator(command.selector)
    if (typeof command.role === 'string' && typeof command.name === 'string') {
      return page.getByRole(command.role, { name: command.name, exact: command.exact !== false })
    }
    throw new Error('Supply a selector or an accessible role and name')
  }

  async function attach(
    command: AttachCommand,
    name: string,
    type: string,
    bytes: Buffer,
    viewport: Dimensions | null
  ): Promise<Record<string, unknown>> {
    const { checkKey, checkId } = command
    const stable = structured && typeof checkId === 'string'
    if (name.length < 1 || name.length > 120) throw new Error('Invalid evidence target')
    const url = new URL('/asset', server)
    if (stable) {
      url.searchParams.set('checkId', checkId)
    } else {
      if (typeof checkKey !== 'string' || !/^\d+-\d+$/.test(checkKey)) throw new Error('Invalid evidence target')
      url.searchParams.set('check', checkKey)
    }
    url.searchParams.set('name', name)
    if (stable) {
      let leg: 'desktop' | 'phone' | 'backend' | undefined
      if (command.leg === 'backend') leg = 'backend'
      else if (viewport !== null)
        leg = LIVE_VIEWPORTS.find((preset) => preset.width === viewport.width && preset.height === viewport.height)?.id
      if (leg === undefined || (command.leg !== undefined && command.leg !== leg))
        throw new Error('Capture dimensions must match the evidence leg')
      url.searchParams.set('leg', leg)
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': type },
      body: new Uint8Array(bytes),
    })
    if (!response.ok) throw new Error(`Evidence upload failed with HTTP ${response.status}`)
    const payload: unknown = await response.json()
    const id = isRecord(payload) && typeof payload['id'] === 'string' ? payload['id'] : undefined
    return { checkId, checkKey, id, name, bytes: bytes.length }
  }

  async function overlayPresent(): Promise<boolean> {
    return page.evaluate(() => document.getElementById('qa-agent-input-overlay') !== null)
  }

  async function restoreOverlay(): Promise<void> {
    if (
      overlayEnabled &&
      !paused &&
      page.url() !== 'about:blank' &&
      new URL(page.url()).origin === app.origin &&
      !(await overlayPresent())
    ) {
      await page.addScriptTag({ path: overlayScript })
    }
  }

  async function markCheck(command: MarkCommand): Promise<unknown> {
    if (structured) {
      const { checkId, leg, verdict, observation, notRun } = command
      const evidenceIds = command.evidenceIds ?? []
      if (checkId === undefined || leg === undefined || verdict === undefined || observation === undefined) {
        throw new Error('A structured mark requires checkId, leg, verdict, and observation')
      }
      if (leg !== 'backend' && notRun !== true) ensureAppOrigin()
      if (notRun === true && verdict !== 'blocked' && verdict !== 'needs-human')
        throw new Error('An unrun leg must be blocked or need human review')
      return record({
        type: 'result',
        checkId,
        leg,
        verdict,
        observation,
        evidenceIds,
        viewport: leg === 'backend' || notRun === true ? null : currentViewport(),
      })
    }
    if (
      typeof command.checkKey !== 'string' ||
      !/^\d+-\d+$/.test(command.checkKey) ||
      command.verdict === undefined ||
      typeof command.notes !== 'string' ||
      command.notes.length > 2000 ||
      (command.verdict !== 'pass' && command.notes.trim().length === 0)
    )
      throw new Error('Invalid check result')
    const read = await fetch(new URL('/state', server))
    if (!read.ok) throw new Error(`Shared plan read failed with HTTP ${read.status}`)
    const current: unknown = await read.json()
    if (!isRecord(current)) throw new Error('Shared plan state is invalid')
    const currentState: Record<string, unknown> = isRecord(current['state']) ? current['state'] : {}
    const state = { ...currentState, [command.checkKey]: { verdict: command.verdict, notes: command.notes } }
    const saved = await fetch(new URL('/state', server), {
      method: 'POST',
      headers: { origin: server.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ writer, version: current['version'], state, recommendations: current['recommendations'] }),
    })
    if (saved.status === 409) throw new Error('Shared plan changed; inspect and retry this check')
    if (!saved.ok) throw new Error(`Shared plan save failed with HTTP ${saved.status}`)
    const verified = await fetch(new URL('/state', server))
    const after: unknown = await verified.json()
    const afterState: Record<string, unknown> = isRecord(after) && isRecord(after['state']) ? after['state'] : {}
    const result = afterState[command.checkKey]
    if (!isRecord(result) || result['verdict'] !== command.verdict || result['notes'] !== command.notes)
      throw new Error('Shared plan did not retain the check result')
    return {
      checkKey: command.checkKey,
      verdict: command.verdict,
      version: isRecord(after) ? after['version'] : undefined,
    }
  }

  async function stopVideo(command: VideoStopCommand): Promise<Record<string, unknown>> {
    if (!recording) throw new Error('No recording is active')
    recording = false
    const captured = frames
    frames = []
    if (captured.length < 2) throw new Error('Recording has too few frames')
    const scratch = await mkdtemp(join(tmpdir(), 'qa-agent-video-'))
    try {
      await Promise.all(
        captured.map(async (frame, index) =>
          writeFile(join(scratch, `frame-${String(index).padStart(4, '0')}.jpg`), frame)
        )
      )
      const output = join(scratch, 'failure.mp4')
      const run = spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-framerate',
          '4',
          '-i',
          'frame-%04d.jpg',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          output,
        ],
        { cwd: scratch, encoding: 'utf8' }
      )
      if (run.error !== undefined) {
        if ('code' in run.error && run.error.code === 'ENOENT')
          throw new Error('Install ffmpeg and add it to PATH before recording again, or attach screenshots instead.', {
            cause: run.error,
          })
        throw new Error(`Could not launch ffmpeg: ${run.error.message}`, { cause: run.error })
      }
      if (run.status !== 0) {
        const stderr = run.stderr.trim()
        throw new Error(
          `Video encoder failed: ${stderr === '' ? (run.signal ?? `exit status ${String(run.status)}`) : stderr}`
        )
      }
      return attach(command, command.name, 'video/mp4', await readFile(output), recordingViewport)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  async function handle(command: BrowserCommand): Promise<unknown> {
    if (leftAppOrigin && command.op !== 'close') {
      throw new Error('The browser left the local app origin; the session no longer accepts commands')
    }
    const recoverable = isRecoverableNavigationError(page.url())
    if (recoverable && command.op !== 'goto' && command.op !== 'close') {
      throw new Error('The page is on a browser error page; use goto to recover')
    }
    if (!['close', 'pause'].includes(command.op) && !recoverable) ensureAppOrigin()
    switch (command.op) {
      case 'goto': {
        const target = new URL(command.url, app)
        if (target.origin !== app.origin) throw new Error('Navigation must stay on the local app origin')
        await page.goto(target.toString(), { waitUntil: 'domcontentloaded' })
        ensureAppOrigin()
        await restoreOverlay()
        message = `Opened ${target.pathname}`
        return { url: page.url() }
      }
      case 'snapshot': {
        ensureAppOrigin()
        const body = (await page.locator('body').innerText()).slice(0, 6000)
        let aria = ''
        try {
          aria = (await page.locator('body').ariaSnapshot()).slice(0, 6000)
        } catch {
          /* older Playwright versions may lack ariaSnapshot */
        }
        const focus = await page.evaluate(() => ({
          tag: document.activeElement?.tagName ?? '',
          label: document.activeElement?.getAttribute('aria-label') ?? '',
        }))
        return { url: page.url(), title: await page.title(), body, aria, focus, viewport: page.viewportSize() }
      }
      case 'waitFor': {
        const state = command.state ?? 'visible'
        const timeout = command.timeoutMs ?? 10000
        if (
          !['visible', 'hidden'].includes(state) ||
          !Number.isSafeInteger(timeout) ||
          timeout < 100 ||
          timeout > 30000
        ) {
          throw new Error('Wait state or timeout is invalid')
        }
        ensureAppOrigin()
        await targetLocator(command).waitFor({ state, timeout })
        await restoreOverlay()
        message = 'Waited for app state'
        return { url: page.url(), state }
      }
      case 'inspectValue': {
        if (command.expectedText !== undefined && command.expectedText.length > 16384)
          throw new Error('Expected text is invalid or too long')
        ensureAppOrigin()
        const target = targetLocator(command)
        if (!(await target.isVisible()) || !(await target.isEditable()))
          throw new Error('Target must be a visible editable field')
        const inputType = await target.evaluate((element) => {
          if (element instanceof HTMLTextAreaElement) return 'textarea'
          if (element instanceof HTMLInputElement) return element.type
          return ''
        })
        if (!['textarea', 'text', 'search', 'url', 'tel', 'email'].includes(inputType))
          throw new Error('Target must be a visible non-secret text field')
        const value = await target.inputValue()
        await restoreOverlay()
        message = 'Inspected editable field length'
        const result: Record<string, unknown> = { url: page.url(), characters: value.length }
        if (command.expectedText !== undefined) result['matches'] = value === command.expectedText
        return result
      }
      case 'resize': {
        if (
          !Number.isSafeInteger(command.width) ||
          command.width < 320 ||
          command.width > 1920 ||
          !Number.isSafeInteger(command.height) ||
          command.height < 240 ||
          command.height > 1200
        ) {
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
        if (
          !Number.isFinite(deltaX) ||
          !Number.isFinite(deltaY) ||
          Math.abs(deltaX) > 2000 ||
          Math.abs(deltaY) > 2000 ||
          (deltaX === 0 && deltaY === 0)
        ) {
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
        let responseSummary: Record<string, unknown> | undefined
        if (command.waitForResponse !== undefined) {
          const wait = command.waitForResponse
          const method = wait.method
          const path = wait.path
          const timeout = wait.timeoutMs ?? 10000
          if (
            !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
            !path.startsWith('/api/') ||
            path.includes('?') ||
            path.includes('#') ||
            path.includes('..') ||
            path.length > 300 ||
            !Number.isSafeInteger(timeout) ||
            timeout < 100 ||
            timeout > 30000
          ) {
            throw new Error('Response wait must use an app API path and a bounded method and timeout')
          }
          const [response] = await Promise.all([
            page.waitForResponse(
              (candidate) => {
                const url = new URL(candidate.url())
                return url.origin === app.origin && url.pathname === path && candidate.request().method() === method
              },
              { timeout }
            ),
            target.click(),
          ])
          responseSummary = { method, status: response.status(), ok: response.ok() }
          message = `Clicked target and received HTTP ${response.status()}`
        } else {
          await target.click()
          message = `Clicked ${command.name ?? command.selector ?? 'target'}`
        }
        ensureAppOrigin()
        await restoreOverlay()
        return { url: page.url(), ...(responseSummary !== undefined ? { response: responseSummary } : {}) }
      }
      case 'hover':
        await targetLocator(command).hover()
        ensureAppOrigin()
        await restoreOverlay()
        message = 'Hovered target'
        return { url: page.url() }
      case 'press':
        await page.keyboard.press(command.key)
        ensureAppOrigin()
        await restoreOverlay()
        message = `Pressed ${command.key}`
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
        ensureAppOrigin()
        const result = await runFileTransfer.upload(page, targetLocator(command), command.fileId)
        ensureAppOrigin()
        await restoreOverlay()
        message = 'Selected a downloaded file in the app'
        return { url: page.url(), ...result }
      }
      case 'fill':
        await targetLocator(command).fill(command.text)
        ensureAppOrigin()
        await restoreOverlay()
        message = 'Filled field'
        return { url: page.url() }
      case 'fillRepeat': {
        if (
          command.text.length < 1 ||
          command.text.length > 256 ||
          !Number.isSafeInteger(command.count) ||
          command.count < 1
        )
          throw new Error('Repeated text or count is invalid')
        const characters = command.text.length * command.count
        if (characters > 65536) throw new Error('Repeated text exceeds the 65,536-character limit')
        await targetLocator(command).fill(command.text.repeat(command.count))
        ensureAppOrigin()
        await restoreOverlay()
        message = 'Filled field with repeated text'
        return { url: page.url(), characters }
      }
      case 'type': {
        if (command.text.length > 5000) throw new Error('Text is missing or too long')
        const target = targetLocator(command)
        await target.click()
        if (command.replace === true) await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
        await page.keyboard.insertText(command.text)
        ensureAppOrigin()
        await restoreOverlay()
        message = 'Typed text'
        return { url: page.url(), characters: command.text.length }
      }
      case 'script': {
        ensureAppOrigin()
        if (command.path.length === 0) throw new Error('Script path is required')
        const scriptPath = resolve(process.env['INIT_CWD'] ?? process.cwd(), command.path)
        const kind = classifyScriptPath(scriptPath, { overlayScript })
        paused = true
        if (kind === 'overlay') {
          await page.addScriptTag({ path: scriptPath })
          overlayEnabled = true
          message = 'Input overlay ready'
          return { paused: true, script: 'overlay' }
        }
        let evaluated: unknown
        let failed = false
        try {
          evaluated = await page.evaluate(await readFile(scriptPath, 'utf8'))
        } catch {
          failed = true
        }
        ensureAppOrigin()
        return {
          paused: true,
          script: 'login-handoff',
          handoff: failed ? sanitizeHandoffResult(null) : sanitizeHandoffResult(evaluated),
        }
      }
      case 'pause':
        paused = true
        return { paused }
      case 'resume':
        paused = false
        await restoreOverlay()
        await publishFrame()
        return { paused }
      case 'status':
        if (command.message.length > 160) throw new Error('Status message is invalid')
        message = command.message
        await publishFrame()
        return { message }
      case 'mark':
        return markCheck(command)
      case 'capture': {
        if (!(await overlayPresent())) throw new Error('Add the input overlay after login before capturing evidence')
        const viewport = currentViewport()
        const png = await page.screenshot({ type: 'png', scale: 'css' })
        const current = currentViewport()
        if (viewport.width !== current.width || viewport.height !== current.height)
          throw new Error('Viewport changed while capturing evidence')
        return attach(command, command.name, 'image/png', png, viewport)
      }
      case 'videoStart':
        if (!(await overlayPresent())) throw new Error('Add the input overlay after login before recording')
        frames = []
        recordingViewport = currentViewport()
        recording = true
        return { recording: true }
      case 'videoStop':
        return stopVideo(command)
      case 'close':
        lifecycle.running = false
        return { closed: true }
    }
  }

  process.stdout.write(
    `${JSON.stringify({ ready: true, app: app.origin, watch: new URL('/watch', server).toString() })}\n`
  )
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of input) {
    if (line.trim().length === 0) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      process.stdout.write(`${JSON.stringify({ id: null, ok: false, error: 'Invalid command JSON' })}\n`)
      continue
    }
    const id = replyId(raw)
    let outcome: 'ok' | 'error' | 'timeout' = 'ok'
    const startedAt = new Date().toISOString()
    const started = performance.now()
    let command: BrowserCommand | undefined
    try {
      command = BrowserCommandSchema.parse(raw)
      const result = await handle(command)
      const reply: BrowserReply = { id, ok: true, result }
      process.stdout.write(`${JSON.stringify(reply)}\n`)
    } catch (error) {
      outcome = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'error'
      const reply: BrowserReply = { id, ok: false, error: error instanceof Error ? error.message : 'Command failed' }
      process.stdout.write(`${JSON.stringify(reply)}\n`)
    }
    if (structured && command !== undefined && /^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(command.op)) {
      const checkId = 'checkId' in command && typeof command.checkId === 'string' ? command.checkId : undefined
      const leg = 'leg' in command && typeof command.leg === 'string' ? command.leg : undefined
      try {
        await record({
          type: 'timing',
          phase: ['capture', 'videoStart', 'videoStop'].includes(command.op) ? 'evidence' : 'browser',
          operation: command.op,
          outcome,
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: performance.now() - started,
          ...(checkId !== undefined ? { checkId } : {}),
          ...(checkId !== undefined && leg !== undefined ? { leg } : {}),
        })
      } catch (error) {
        process.stderr.write(`Timing not recorded: ${error instanceof Error ? error.message : 'unknown error'}\n`)
      }
    }
    if (command?.op === 'close' && outcome === 'ok') break
  }
  lifecycle.running = false
  input.close()
  await page.close({ runBeforeUnload: false })
  await runFileTransfer.close()
  await frameLoop
  await context.close()
  await browser.close()
}
