/**
 * Shared QA plan server.
 *   qa-run serve <plan.json> <local-app-url> [--resume <run-dir>]
 */
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findLiveViewport, LIVE_VIEWPORTS } from '../browser/viewports.js'
import { renderQaPlan, renderQaPlanFile, validateQaPlan } from '../qa-plan/plan.js'
import type { QaPlan } from '../qa-plan/plan.js'
import { exportRun } from './export.js'
import { openRun } from './store.js'
import type { RunStore } from './store.js'

type SharedEntry = { readonly verdict: string; readonly notes: string }
type SharedState = Record<string, SharedEntry>
const evidenceMediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm'] as const
type EvidenceMediaType = (typeof evidenceMediaTypes)[number]

function isEvidenceMediaType(value: unknown): value is EvidenceMediaType {
  return evidenceMediaTypes.some((type) => type === value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
type StoredAsset = {
  readonly id: string
  readonly checkKey: string
  readonly name: string
  readonly type: EvidenceMediaType
  readonly bytes: Buffer
}

const repoDir = resolve(fileURLToPath(new URL('../../../../', import.meta.url)))
const usage = 'Usage: qa-run serve <plan.json> <local-app-url> [--resume <run-dir>]\n'

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = argv
  const refuse = (message: string): never => {
    process.stderr.write(`${message.length > 0 ? `${message}\n` : ''}${usage}`)
    process.exit(64)
  }
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    process.stdout.write(usage)
    process.exit(0)
  }
  const base = process.env['INIT_CWD'] ?? process.cwd()
  const resumeArg = args.length === 4 && args[2] === '--resume' ? args[3] : undefined
  const resume = resumeArg === undefined ? undefined : resolve(base, resumeArg)
  const input = args[0] === undefined ? undefined : resolve(base, args[0])
  const appArg = args[1]
  if (input === undefined || appArg === undefined) return refuse('')
  if (args.length !== 2 && resume === undefined) return refuse('')
  if (input.startsWith('-') || appArg.startsWith('-') || resume?.startsWith('-') === true) return refuse('')
  let site: URL
  try {
    site = new URL(appArg)
  } catch {
    return refuse(`Not a URL: ${appArg}`)
  }
  if (
    site.protocol !== 'http:' ||
    site.username !== '' ||
    site.password !== '' ||
    !['localhost', '127.0.0.1'].includes(site.hostname)
  )
    refuse('The app URL must be local')
  const siteUrl = site.toString()
  const siteAttr = siteUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  const rawPlan = await readFile(input, 'utf8')
  const inputPlan: QaPlan = validateQaPlan(JSON.parse(rawPlan))
  if (resume !== undefined && inputPlan.execution === undefined)
    return refuse('Resume requires a structured execution plan')
  const structured = inputPlan.execution !== undefined
  const store: RunStore | null = structured
    ? await openRun({
        plan: inputPlan,
        raw: rawPlan,
        appUrl: siteUrl,
        resume,
        runtimeIdentity: process.env['QA_RUN_RUNTIME_IDENTITY'],
      })
    : null
  const runId = store?.identity.runId ?? randomUUID().slice(0, 8)
  let plan = store?.plan() ?? inputPlan
  const checkIds = new Map<string, string>()
  const checkKeys = new Set<string>()
  const keysForIds = new Map<string, string>()
  function indexChecks(): void {
    plan.sections.forEach((section, si) =>
      section.checks.forEach((check, ii) => {
        const key = `${si}-${ii}`
        checkIds.set(key, check.id)
        checkKeys.add(key)
        keysForIds.set(check.id, key)
      })
    )
  }
  indexChecks()
  const template =
    store !== null ? await readFile(join(repoDir, '.agents/skills/create-pr-test-plan/template.html'), 'utf8') : null
  let baseHtml: string
  if (store !== null) {
    baseHtml = renderQaPlan(plan, template ?? '', runId, 'run')
  } else {
    const scratch = await mkdtemp(join(tmpdir(), 'qa-live-prototype-'))
    try {
      const output = join(scratch, 'plan.html')
      await renderQaPlanFile(input, output)
      baseHtml = await readFile(output, 'utf8')
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }
  const resultState = (): SharedState =>
    Object.fromEntries(
      [...checkIds].map(([key, id]) => [key, store === null ? { verdict: '', notes: '' } : store.combined(id)])
    )
  let sharedState: SharedState = store !== null ? resultState() : {}
  let sharedRecommendations = store?.snapshot().recommendations ?? ''
  let version = 0
  let liveFrame: Buffer | null = null
  let liveVersion = 0
  let liveMessage = 'Waiting for the isolated browser'
  let liveViewport: { width: number; height: number } | null = null
  let requestedViewport: { id: string; preset: string; label: string } | null = null
  function initialAssets(current: RunStore): Array<[string, StoredAsset]> {
    const result: Array<[string, StoredAsset]> = []
    for (const asset of current.snapshot().assets) {
      const checkKey = keysForIds.get(asset.checkId)
      if (checkKey === undefined) continue
      result.push([
        asset.id,
        {
          id: asset.id,
          checkKey,
          name: asset.name,
          type: asset.mediaType,
          bytes: current.readAsset(asset),
        },
      ])
    }
    return result
  }
  const assets = new Map<string, StoredAsset>(store === null ? [] : initialAssets(store))
  const attachmentList = (): Record<string, Array<{ id: string; name: string; type: string }>> =>
    Object.fromEntries(
      [...checkKeys].map((key) => [
        key,
        [...assets]
          .filter(([, asset]) => asset.checkKey === key)
          .map(([id, asset]) => ({ id, name: asset.name, type: asset.type })),
      ])
    )
  function hasMediaSignature(type: EvidenceMediaType, bytes: Buffer): boolean {
    if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    if (type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    if (type === 'image/webp')
      return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    if (type === 'video/mp4') return bytes.toString('ascii', 4, 8) === 'ftyp'
    return bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))
  }
  if (store !== null) process.stdout.write(`Run directory: ${store.directory}\n`)
  const injected = String.raw`<style>
  .item-content > .item-note { display: block; width: 100%; margin: 8px 0 0; }
  .qa-attachments { width: min(100%, 520px); min-width: 0; margin: 8px 0 4px; font-size: 12px; }
  .qa-attachments-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .qa-attachments-head strong { color: var(--text-muted); font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; }
  .qa-file-input { position: absolute; width: 1px; height: 1px; opacity: 0; overflow: hidden; }
  .qa-attach-btn { display: inline-block; cursor: pointer; color: var(--highlight); font-size: 12px; }
  .qa-attach-btn:hover { text-decoration: underline; }
  .qa-file-input:focus-visible + .qa-attach-btn { outline: 2px solid var(--highlight); outline-offset: 2px; }
  .qa-asset { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 6px; margin-top: 6px; border: 1px solid var(--border); border-radius: 3px; background: var(--surface); }
  .qa-asset img, .qa-asset video { flex: 0 0 100px; width: 100px; height: 64px; object-fit: cover; background: var(--cb-bg); }
  .qa-asset-info { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
  .qa-asset-info a { max-width: 100%; overflow-wrap: anywhere; color: var(--highlight); }
</style><script>
(() => {
  let version = -1
  const initialCheckCount = plan.reduce((count, section) => count + section.items.length, 0)
  let initialized = false
  const writerKey = 'qa-shared-writer-${runId}'
  let writer = sessionStorage.getItem(writerKey)
  if (!writer) { writer = crypto.randomUUID(); sessionStorage.setItem(writerKey, writer) }
  let pending = false
  let sending = false
  let conflicted = false
  let attachments = {}
  const localSaveState = saveState
  const localRender = render
  const localFormatAll = formatAll
  const localFormatFindings = formatFindings
  const assetLines = failedOnly => Object.entries(attachments).flatMap(([key, items]) => {
    if (failedOnly && entry(key).verdict !== 'fail') return []
    return items.map(item => '- ' + key + ': ' + (item.type.startsWith('image/') ? 'Screenshot' : 'Video') + ' — ' + location.origin + '/asset/' + item.id)
  })
  formatAll = function () {
    const lines = assetLines(false)
    return localFormatAll() + (lines.length ? '\n\n## Attachments\n' + lines.join('\n') : '')
  }
  formatFindings = function () {
    const result = localFormatFindings()
    const lines = assetLines(true)
    return { ...result, text: result.text + (lines.length ? '\n\n## Attachments\n' + lines.join('\n') : '') }
  }
  render = function () {
    localRender()
    drawAttachments()
    if (${structured}) {
      document.querySelectorAll('.verdict-btn, .item-note, button[onclick="resetAll()"]').forEach(control => { control.disabled = true })
    }
  }
  saveState = function (nextState) {
    localSaveState(nextState)
    queuePush()
  }
  document.getElementById('recommendations').addEventListener('input', queuePush)
  function queuePush() {
    if (conflicted) return
    if (!initialized) { alert('The shared plan is still loading. Wait for it to sync, then enter the result again.'); void refresh(); return }
    pending = true
    void flush()
  }
  async function flush() {
    if (sending) return
    sending = true
    try {
      while (pending) {
        pending = false
        const response = await fetch('/state', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ writer, version, state, recommendations })
        })
        if (response.status === 409) {
          conflicted = true
          pending = false
          alert('The shared plan changed in another session. Copy your unsaved note, then reload and re-enter it.')
          return
        }
        if (!response.ok) throw new Error('Shared result save failed')
        version = (await response.json()).version
      }
    } catch (error) {
      conflicted = true
      pending = false
      alert('The shared plan could not save this change. Copy your unsaved note, then reload before exporting.')
      console.error(error)
    } finally {
      sending = false
    }
  }
  async function refresh() {
    if (pending || sending || conflicted) return
    try {
      const response = await fetch('/state', { cache: 'no-store' })
      const next = await response.json()
      if (next.checkCount !== initialCheckCount) { window.location.reload(); return }
      if (next.version === version) return
      version = next.version
      initialized = true
      state = next.state
      recommendations = next.recommendations
      attachments = next.attachments
      localSaveState(state)
      localStorage.setItem(RECOMMENDATIONS_KEY, recommendations)
      document.getElementById('recommendations').value = recommendations
      render()
    } catch { /* server may be stopping */ }
  }
  function drawAttachments() {
    document.querySelectorAll('#sections .item').forEach((item, index) => {
      const key = k(...indexToPosition(index))
      const content = item.querySelector('.item-content')
      const note = item.querySelector('.item-note')
      if (note) content.append(note)
      const assets = attachments[key] || []
      const box = document.createElement('div')
      box.className = 'qa-attachments'
      const head = document.createElement('div')
      head.className = 'qa-attachments-head'
      const heading = document.createElement('strong')
      heading.textContent = 'Evidence (' + assets.length + ')'
      const input = document.createElement('input')
      input.type = 'file'
      input.id = 'qa-file-' + key
      input.className = 'qa-file-input'
      input.accept = 'image/png,image/jpeg,image/webp,video/mp4,video/webm'
      input.setAttribute('aria-label', 'Attach screenshot or video for ' + key)
      input.addEventListener('change', async () => {
        const file = input.files?.[0]
        if (!file) return
        const response = await fetch('/asset?check=' + encodeURIComponent(key) + '&name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'content-type': file.type }, body: file })
        if (!response.ok) { alert('Attachment failed'); return }
        await refresh()
      })
      const attachLabel = document.createElement('label')
      attachLabel.className = 'qa-attach-btn'
      attachLabel.htmlFor = input.id
      attachLabel.textContent = assets.length ? '+ Add more' : '+ Add evidence'
      head.append(input)
      if (assets.length) head.append(heading)
      head.append(attachLabel)
      box.append(head)
      for (const asset of assets) {
        const row = document.createElement('div')
        row.className = 'qa-asset'
        const media = document.createElement(asset.type.startsWith('image/') ? 'img' : 'video')
        media.src = '/asset/' + asset.id
        if (media.tagName === 'IMG') media.alt = asset.name
        else media.controls = true
        const link = document.createElement('a')
        link.href = media.src
        link.textContent = asset.name
        link.target = '_blank'
        const remove = document.createElement('button')
        remove.type = 'button'
        remove.className = 'btn'
        remove.textContent = 'Remove'
        remove.addEventListener('click', async () => {
          await fetch('/asset/' + asset.id, { method: 'DELETE' })
          await refresh()
        })
        const info = document.createElement('div')
        info.className = 'qa-asset-info'
        info.append(link, remove)
        row.append(media, info)
        box.append(row)
      }
      content.append(box)
    })
  }
  function indexToPosition(index) {
    for (let si = 0; si < plan.length; si++) {
      if (index < plan[si].items.length) return [si, index]
      index -= plan[si].items.length
    }
    throw new Error('Unknown plan check')
  }
  drawAttachments()
  void refresh()
  setInterval(refresh, 1000)
})()
</script>`
  function sharedHtml(): string {
    const storageKeyLine = baseHtml.match(/^const STORAGE_KEY = '[^']*'$/m)?.[0]
    if (storageKeyLine === undefined) throw new Error('Rendered plan is missing its storage key')
    return baseHtml
      .replace(storageKeyLine, `const STORAGE_KEY = 'qa-shared-${runId}'`)
      .replace('</body>', `${injected}\n</body>`)
  }
  const viewportButtons = LIVE_VIEWPORTS.map(
    (viewport) =>
      `<button type="button" data-viewport="${viewport.id}" aria-pressed="false">${viewport.label}<span>${viewport.width} × ${viewport.height}</span></button>`
  ).join('')
  const splitHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Shared QA plan — split view</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2">
<style>
  * { box-sizing: border-box }
  body { margin: 0 }
  main { --plan-size: 50%; display: grid; grid-template-columns: minmax(0,var(--plan-size)) 10px minmax(0,1fr); height: 100vh; background: #d0d0d0 }
  iframe { width: 100%; height: 100%; border: 0; background: white }
  #divider { position: relative; border: 0; padding: 0; background: #c6c9cc; cursor: col-resize; touch-action: none }
  #divider:hover, #divider:focus-visible, body.dragging #divider { background: #1e82d8 }
  #divider::after { content: '⋮'; position: absolute; top: 50%; left: 50%; transform: translate(-50%,-50%); color: #263238; font: 22px system-ui }
  #divider:hover::after, #divider:focus-visible::after, body.dragging #divider::after { color: white }
  #divider:focus-visible { outline: 2px solid #1e82d8; outline-offset: -2px }
  body.dragging iframe { pointer-events: none }
  @media (max-width: 900px) {
    main { grid-template-columns: 1fr; grid-template-rows: minmax(0,var(--plan-size)) 10px minmax(0,1fr) }
    #divider { cursor: row-resize }
    #divider::after { content: '⋯' }
  }
</style></head><body>
<main id="split"><iframe title="Shared QA plan" src="/"></iframe><div id="divider" role="separator" aria-label="Resize plan and website" aria-orientation="vertical" aria-valuemin="20" aria-valuemax="80" tabindex="0"></div><iframe title="Website under test" src="${siteAttr}"></iframe></main>
<script>
  const split = document.getElementById('split')
  const divider = document.getElementById('divider')
  const horizontal = matchMedia('(max-width: 900px)')
  let size = Number(localStorage.getItem('qa-prototype-plan-size')) || 50
  function update(value) {
    size = Math.max(20, Math.min(80, value))
    split.style.setProperty('--plan-size', size + '%')
    divider.setAttribute('aria-valuenow', String(Math.round(size)))
    divider.setAttribute('aria-orientation', horizontal.matches ? 'horizontal' : 'vertical')
    localStorage.setItem('qa-prototype-plan-size', String(size))
  }
  update(size)
  horizontal.addEventListener('change', () => update(size))
  divider.addEventListener('pointerdown', event => {
    divider.setPointerCapture(event.pointerId)
    document.body.classList.add('dragging')
  })
  divider.addEventListener('pointermove', event => {
    if (!divider.hasPointerCapture(event.pointerId)) return
    const rect = split.getBoundingClientRect()
    update(100 * (horizontal.matches ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width))
  })
  divider.addEventListener('pointerup', event => {
    divider.releasePointerCapture(event.pointerId)
    document.body.classList.remove('dragging')
  })
  divider.addEventListener('keydown', event => {
    const delta = horizontal.matches ? { ArrowUp: -5, ArrowDown: 5 }[event.key] : { ArrowLeft: -5, ArrowRight: 5 }[event.key]
    if (delta === undefined) return
    event.preventDefault()
    update(size + delta)
  })
</script></body></html>`
  const watchHtml = splitHtml
    .replace('<title>Shared QA plan — split view</title>', '<title>Shared QA plan — live agent view</title>')
    .replace(
      '</style>',
      `
  #live-view { min-width: 0; min-height: 0; overflow: hidden; display: grid; grid-template-rows: auto minmax(0,1fr); background: #20242a; color: white; font: 13px system-ui }
  #live-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 50px; padding: 6px 10px; background: #171a1f; }
  #live-toolbar-label { color: #d8dce0; font-weight: 600; white-space: nowrap; }
  #live-presets { display: flex; flex-wrap: wrap; gap: 5px; }
  #live-presets button { display: inline-flex; align-items: center; gap: 6px; min-height: 36px; padding: 4px 9px; border: 1px solid #68717d; border-radius: 5px; background: #282e36; color: white; font: inherit; cursor: pointer; }
  #live-presets button:hover:not(:disabled) { background: #39424d; }
  #live-presets button[aria-pressed="true"] { border-color: #79b8ff; background: #173b5d; }
  #live-presets button:focus-visible { outline: 2px solid #79b8ff; outline-offset: 2px; }
  #live-presets button:disabled { opacity: .55; cursor: wait; }
  #live-presets button span { color: #bdc5ce; font-size: 11px; white-space: nowrap; }
  #live-viewport-status { margin-left: auto; color: #bdc5ce; white-space: nowrap; }
  #live-status { max-width: min(32ch, 100%); overflow: hidden; color: #d8dce0; text-overflow: ellipsis; white-space: nowrap; }
  #live-stage { position: relative; min-width: 0; min-height: 0; overflow: hidden; display: grid; place-items: center; background: #20242a; }
  #live-frame { min-width: 0; min-height: 0; max-width: 100%; max-height: 100%; width: 100%; height: 100%; object-fit: contain }
  #live-placeholder { color: #d8dce0; text-align: center; padding: 20px }
  </style>`
    )
    .replace(
      `<iframe title="Website under test" src="${siteAttr}"></iframe>`,
      `<section id="live-view" aria-label="Live isolated browser"><div id="live-toolbar"><span id="live-toolbar-label">Agent browser · Live view</span><div id="live-presets" role="group" aria-label="Isolated browser viewport">${viewportButtons}</div><span id="live-viewport-status" role="status">Waiting for browser</span><span id="live-status" role="status">Waiting for the isolated browser</span></div><div id="live-stage"><img id="live-frame" alt="Website under test in the isolated agent browser" hidden><p id="live-placeholder">Waiting for the isolated browser to start…</p></div></section>`
    )
    .replace(
      '</script></body></html>',
      `
  const frame = document.getElementById('live-frame')
  const status = document.getElementById('live-status')
  const placeholder = document.getElementById('live-placeholder')
  const viewportStatus = document.getElementById('live-viewport-status')
  const viewportButtons = [...document.querySelectorAll('#live-presets button')]
  let liveReady = false
  async function requestViewport(button) {
    if (!liveReady || button.disabled) return
    viewportButtons.forEach(item => { item.disabled = true })
    viewportStatus.textContent = 'Requesting ' + button.textContent.replace(/\\s+/g, ' ').trim() + '…'
    try {
      const response = await fetch('/live/viewport', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preset: button.dataset.viewport })
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Viewport change failed')
      viewportStatus.textContent = 'Applying ' + button.textContent.replace(/\\s+/g, ' ').trim() + '…'
    } catch (error) {
      viewportStatus.textContent = error instanceof Error ? error.message : 'Viewport change failed'
      viewportButtons.forEach(item => { item.disabled = !liveReady })
    }
  }
  viewportButtons.forEach(button => button.addEventListener('click', () => { void requestViewport(button) }))
  let liveVersion = -1
  async function updateLive() {
    try {
      const response = await fetch('/live/status', { cache: 'no-store' })
      const current = await response.json()
      status.textContent = current.message
      liveReady = Boolean(current.ready)
      const viewport = current.viewport
      const activeViewport = viewport ? viewport.width + ' × ' + viewport.height : 'Waiting for browser'
      const pending = current.requestedViewport
      viewportStatus.textContent = pending
        ? 'Applying ' + pending.label + '…'
        : activeViewport
      viewportButtons.forEach(button => {
        button.disabled = !liveReady || Boolean(pending)
        const preset = ${JSON.stringify(LIVE_VIEWPORTS)}.find(item => item.id === button.dataset.viewport)
        button.setAttribute('aria-pressed', String(Boolean(viewport && preset && viewport.width === preset.width && viewport.height === preset.height)))
      })
      if (!current.ready) {
        liveVersion = -1
        frame.hidden = true
        placeholder.hidden = false
        return
      }
      if (current.ready && current.version !== liveVersion) {
        liveVersion = current.version
        frame.src = '/live/frame?v=' + liveVersion
        frame.hidden = false
        placeholder.hidden = true
      }
    } catch { status.textContent = 'Live view disconnected' }
  }
  void updateLive()
  setInterval(updateLive, 350)
  </script></body></html>`
    )

  function setCommonHeaders(response: ServerResponse): void {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
  }

  function setDataHeaders(response: ServerResponse): void {
    setCommonHeaders(response)
    response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
  }

  /** Stream data as bytes. The caller sets its response type before sending. */
  function streamData(response: ServerResponse, body: Buffer): void {
    Readable.from([body]).pipe(response)
  }

  /** Serialize data centrally and escape HTML-significant characters without changing decoded values. */
  function sendJson(response: ServerResponse, status: number, payload: object): void {
    setDataHeaders(response)
    response.statusCode = status
    response.setHeader('Content-Type', 'application/json; charset=utf-8')
    const body = JSON.stringify(payload)
      .replaceAll('&', '\\u0026')
      .replaceAll('<', '\\u003c')
      .replaceAll('>', '\\u003e')
    streamData(response, Buffer.from(body, 'utf8'))
  }

  /** HTML responses only. Only server-owned templates reach this sink. */
  function sendHtml(response: ServerResponse, status: number, body: string): void {
    setCommonHeaders(response)
    response.statusCode = status
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(body)
  }

  /** Send binary evidence or the bundled icon with a fixed media response type. */
  function sendMedia(response: ServerResponse, body: Buffer, type: EvidenceMediaType | 'image/svg+xml'): void {
    setDataHeaders(response)
    switch (type) {
      case 'image/png':
        response.setHeader('Content-Type', 'image/png')
        break
      case 'image/jpeg':
        response.setHeader('Content-Type', 'image/jpeg')
        break
      case 'image/webp':
        response.setHeader('Content-Type', 'image/webp')
        break
      case 'video/mp4':
        response.setHeader('Content-Type', 'video/mp4')
        break
      case 'video/webm':
        response.setHeader('Content-Type', 'video/webm')
        break
      case 'image/svg+xml':
        response.setHeader('Content-Type', 'image/svg+xml')
        break
    }
    streamData(response, body)
  }

  function toBuffer(chunk: unknown): Buffer {
    if (Buffer.isBuffer(chunk)) return chunk
    if (typeof chunk === 'string') return Buffer.from(chunk)
    if (chunk instanceof Uint8Array) return Buffer.from(chunk)
    throw new Error('Unexpected request chunk')
  }

  async function readBody(request: IncomingMessage, limit: number, response: ServerResponse): Promise<string | null> {
    const source: AsyncIterable<unknown> = request
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of source) {
      const buffer = toBuffer(chunk)
      size += buffer.length
      if (size > limit) {
        request.resume()
        sendJson(response, 413, { error: 'too_large' })
        return null
      }
      chunks.push(buffer)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  // Node invokes this handler once per request; the promise is intentionally detached.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const address = server.address()
    if (address === null || typeof address === 'string' || request.headers.host !== `127.0.0.1:${address.port}`) {
      return sendJson(response, 403, { error: 'invalid_host' })
    }
    const sameOrigin = (): boolean => request.headers.origin === `http://${request.headers.host}`
    if (request.method === 'GET' && url.pathname === '/favicon.svg')
      return sendMedia(
        response,
        Buffer.from(
          "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🧪</text></svg>"
        ),
        'image/svg+xml'
      )
    if (request.method === 'GET' && url.pathname === '/') return sendHtml(response, 200, sharedHtml())
    if (request.method === 'GET' && url.pathname === '/split') return sendHtml(response, 200, splitHtml)
    if (request.method === 'GET' && url.pathname === '/watch') return sendHtml(response, 200, watchHtml)
    if (request.method === 'GET' && url.pathname === '/live/status')
      return sendJson(response, 200, {
        version: liveVersion,
        message: liveMessage,
        ready: liveFrame !== null,
        viewport: liveViewport,
        requestedViewport,
      })
    if (request.method === 'GET' && url.pathname === '/live/viewport')
      return sendJson(response, 200, { request: requestedViewport })
    if (request.method === 'POST' && url.pathname === '/live/viewport') {
      if (!sameOrigin() || request.headers['content-type'] !== 'application/json')
        return sendJson(response, 403, { error: 'same_origin_required' })
      if (liveFrame === null) return sendJson(response, 409, { error: 'browser_not_ready' })
      try {
        const body = await readBody(request, 1024, response)
        if (body === null) return
        const value: unknown = JSON.parse(body)
        const preset =
          typeof value === 'object' && value !== null && 'preset' in value ? findLiveViewport(value.preset) : undefined
        if (preset === undefined) return sendJson(response, 400, { error: 'invalid_viewport' })
        if (requestedViewport !== null) return sendJson(response, 409, { error: 'viewport_change_pending' })
        requestedViewport = { id: randomUUID(), preset: preset.id, label: preset.label }
        return sendJson(response, 202, { requestId: requestedViewport.id })
      } catch {
        return sendJson(response, 400, { error: 'invalid_json' })
      }
    }
    if (request.method === 'GET' && url.pathname === '/live/frame')
      return liveFrame !== null
        ? sendMedia(response, liveFrame, 'image/jpeg')
        : sendJson(response, 404, { error: 'no_frame' })
    if (request.method === 'POST' && url.pathname === '/live/frame') {
      if (!sameOrigin() || request.headers['content-type'] !== 'image/jpeg')
        return sendJson(response, 403, { error: 'same_origin_required' })
      const header = request.headers['x-qa-message']
      const rawMessage = Array.isArray(header) ? header[0] : header
      const message = (rawMessage ?? 'Viewing the isolated browser').replace(/[<>]/g, '').slice(0, 160)
      if (message.length === 0) return sendJson(response, 400, { error: 'invalid_message' })
      const width = Number(url.searchParams.get('width'))
      const height = Number(url.searchParams.get('height'))
      const requestId = url.searchParams.get('requestId')
      if (
        !Number.isSafeInteger(width) ||
        width < 320 ||
        width > 1920 ||
        !Number.isSafeInteger(height) ||
        height < 240 ||
        height > 1200
      )
        return sendJson(response, 400, { error: 'invalid_viewport' })
      const completedViewportRequest =
        requestedViewport !== null && requestId === requestedViewport.id
          ? findLiveViewport(requestedViewport.preset)
          : undefined
      if (
        completedViewportRequest !== undefined &&
        (width !== completedViewportRequest.width || height !== completedViewportRequest.height)
      )
        return sendJson(response, 409, { error: 'viewport_mismatch' })
      const chunks: Buffer[] = []
      let size = 0
      const source: AsyncIterable<unknown> = request
      for await (const chunk of source) {
        const buffer = toBuffer(chunk)
        size += buffer.length
        if (size > 2_000_000) return sendJson(response, 413, { error: 'too_large' })
        chunks.push(buffer)
      }
      const bytes = Buffer.concat(chunks)
      if (!hasMediaSignature('image/jpeg', bytes)) return sendJson(response, 400, { error: 'invalid_frame' })
      liveFrame = bytes
      liveMessage = message
      liveViewport = { width, height }
      liveVersion += 1
      if (completedViewportRequest !== undefined) requestedViewport = null
      return sendJson(response, 200, { version: liveVersion })
    }
    if (store !== null && request.method === 'GET' && url.pathname === '/run') {
      return sendJson(response, 200, { identity: store.identity, ...store.snapshot() })
    }
    if (store !== null && request.method === 'GET' && url.pathname === '/run/summary') {
      try {
        return sendJson(response, 200, store.summary())
      } catch {
        return sendJson(response, 500, { error: 'summary_write_failed' })
      }
    }
    if (store !== null && request.method === 'POST' && url.pathname === '/run/events') {
      if (!sameOrigin() || request.headers['content-type'] !== 'application/json')
        return sendJson(response, 403, { error: 'same_origin_required' })
      try {
        const body = await readBody(request, 500000, response)
        if (body === null) return
        const value: unknown = JSON.parse(body)
        const type = typeof value === 'object' && value !== null && 'type' in value ? value.type : undefined
        if (
          typeof type !== 'string' ||
          ![
            'result',
            'prerequisite',
            'review',
            'coverage',
            'supplement',
            'timing',
            'publication-selection',
            'publication',
          ].includes(type)
        ) {
          return sendJson(response, 400, { error: 'unsupported_event' })
        }
        const event = store.record(value)
        if (event.type === 'supplement') {
          plan = store.plan()
          indexChecks()
          baseHtml = renderQaPlan(plan, template ?? '', runId, 'run')
        }
        if (event.type !== 'timing' && event.type !== 'publication') {
          sharedState = resultState()
          version += 1
        }
        return sendJson(response, 200, { version, event })
      } catch (error) {
        return sendJson(response, 400, {
          error: 'invalid_event',
          reason: error instanceof Error ? error.message : 'Event refused',
        })
      }
    }
    if (request.method === 'GET' && url.pathname === '/state')
      return sendJson(response, 200, {
        structured,
        appOrigin: site.origin,
        version,
        checkCount: checkIds.size,
        state: sharedState,
        recommendations: sharedRecommendations,
        attachments: attachmentList(),
      })
    if (request.method === 'GET' && url.pathname === '/export') {
      if (store === null)
        return sendJson(response, 409, {
          error: 'export_blocked',
          reason: 'A pull request export requires a structured execution plan.',
        })
      try {
        const startedAt = new Date().toISOString()
        const started = performance.now()
        store.assertComplete()
        const existing = store.snapshot().bundleSha256
        let bytes: Buffer
        if (existing !== undefined) {
          bytes = store.readBundle(existing)
        } else {
          const versionAtStart = version
          const result = await exportRun({
            baseHtml,
            plan,
            state: sharedState,
            recommendations: sharedRecommendations,
            assets: [...assets.values()],
            runId,
            execution: store.snapshot(),
          })
          if (versionAtStart !== version) throw new Error('The run changed during export. Download again.')
          const alreadyExported = store.snapshot().bundleSha256
          bytes = alreadyExported !== undefined ? store.readBundle(alreadyExported) : result.bytes
          if (alreadyExported === undefined) store.saveBundle(bytes)
        }
        store.record({
          type: 'timing',
          phase: 'export',
          operation: existing !== undefined ? 'download' : 'build',
          startedAt,
          endedAt: new Date().toISOString(),
          durationMs: performance.now() - started,
          outcome: 'ok',
        })
        store.summary()
        const name = `qa-pr-${plan.pr.number}-${plan.pr.headSha.slice(0, 8)}-${runId}.zip`
        response.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${name}"`,
          'content-length': bytes.length,
          'cache-control': 'no-store',
        })
        return response.end(bytes)
      } catch (error) {
        return sendJson(response, 409, {
          error: 'export_blocked',
          reason: error instanceof Error ? error.message : 'Unknown export error',
        })
      }
    }
    if (url.pathname.startsWith('/asset/')) {
      const id = url.pathname.slice('/asset/'.length)
      const asset = assets.get(id)
      if (asset === undefined) return sendJson(response, 404, { error: 'not_found' })
      if (request.method === 'GET') return sendMedia(response, asset.bytes, asset.type)
      if (request.method === 'DELETE') {
        if (!sameOrigin()) return sendJson(response, 403, { error: 'same_origin_required' })
        try {
          store?.record({ type: 'remove-asset', id })
        } catch (error) {
          return sendJson(response, 409, {
            error: 'asset_in_use',
            reason: error instanceof Error ? error.message : 'Evidence is in use',
          })
        }
        assets.delete(id)
        version += 1
        return sendJson(response, 200, { version })
      }
    }
    if (request.method === 'POST' && url.pathname === '/asset') {
      if (!sameOrigin()) return sendJson(response, 403, { error: 'same_origin_required' })
      const checkIdParam = url.searchParams.get('checkId')
      const checkKey =
        checkIdParam !== null ? keysForIds.get(checkIdParam) : (url.searchParams.get('check') ?? undefined)
      const name = url.searchParams.get('name')
      const type = request.headers['content-type']
      if (
        checkKey === undefined ||
        !checkKeys.has(checkKey) ||
        name === null ||
        name.length > 120 ||
        !isEvidenceMediaType(type) ||
        assets.size >= 50
      ) {
        return sendJson(response, 400, { error: 'invalid_asset' })
      }
      const chunks: Buffer[] = []
      let size = 0
      const source: AsyncIterable<unknown> = request
      for await (const chunk of source) {
        const buffer = toBuffer(chunk)
        size += buffer.length
        if (size > 20_000_000) return sendJson(response, 413, { error: 'too_large' })
        chunks.push(buffer)
      }
      const bytes = Buffer.concat(chunks)
      if (!hasMediaSignature(type, bytes)) return sendJson(response, 400, { error: 'invalid_media' })
      if ([...assets.values()].reduce((total, asset) => total + asset.bytes.length, bytes.length) > 100_000_000)
        return sendJson(response, 413, { error: 'too_many_assets' })
      const id = randomUUID()
      const checkId = checkIds.get(checkKey)
      if (checkId === undefined) return sendJson(response, 400, { error: 'invalid_asset' })
      const legParam = url.searchParams.get('leg')
      const leg = legParam === 'desktop' || legParam === 'phone' || legParam === 'backend' ? legParam : null
      try {
        store?.addAsset({ id, checkId, leg, name, type, bytes })
      } catch (error) {
        return sendJson(response, 409, {
          error: 'asset_not_saved',
          reason: error instanceof Error ? error.message : 'Evidence was not saved',
        })
      }
      assets.set(id, { id, checkKey, name, type, bytes })
      version += 1
      return sendJson(response, 200, { id, version })
    }
    if (request.method === 'POST' && url.pathname === '/state') {
      if (!sameOrigin() || request.headers['content-type'] !== 'application/json')
        return sendJson(response, 403, { error: 'same_origin_required' })
      try {
        const body = await readBody(request, 500000, response)
        if (body === null) return
        const value: unknown = JSON.parse(body)
        const record = isRecord(value) ? value : null
        const stateValue = record !== null && isRecord(record['state']) ? record['state'] : null
        const entries = stateValue !== null ? Object.entries(stateValue) : null
        const valid =
          entries !== null &&
          entries.every(
            ([key, candidate]) =>
              checkKeys.has(key) &&
              isRecord(candidate) &&
              typeof candidate['verdict'] === 'string' &&
              ['pass', 'fail', 'blocked', 'needs-human', ''].includes(candidate['verdict']) &&
              typeof candidate['notes'] === 'string' &&
              (store !== null || candidate['notes'].length <= 2000)
          )
        const recommendations = record?.['recommendations']
        const requestVersion = record?.['version']
        const writer = record?.['writer']
        const savedState = record?.['state']
        if (
          !valid ||
          typeof recommendations !== 'string' ||
          recommendations.length > 2000 ||
          typeof requestVersion !== 'number' ||
          !Number.isInteger(requestVersion) ||
          typeof writer !== 'string' ||
          !/^[A-Za-z0-9-]{8,80}$/.test(writer)
        ) {
          return sendJson(response, 400, { error: 'invalid_state' })
        }
        if (requestVersion !== version) {
          return sendJson(response, 409, { error: 'stale_version', version })
        }
        if (store !== null) {
          if (recommendations !== sharedRecommendations)
            store.record({ type: 'recommendations', text: recommendations })
        } else if (isRecord(savedState)) {
          sharedState = Object.fromEntries(
            Object.entries(savedState).map(([key, candidate]) => {
              if (!isRecord(candidate)) throw new Error('Invalid state')
              return [key, { verdict: String(candidate['verdict']), notes: String(candidate['notes']) }]
            })
          )
        }
        sharedRecommendations = recommendations
        version += 1
        return sendJson(response, 200, { version })
      } catch (error) {
        return sendJson(response, 400, {
          error: 'invalid_state',
          reason: error instanceof Error ? error.message : 'Invalid state',
        })
      }
    }
    sendJson(response, 404, { error: 'not_found' })
  })
  server.listen(Number(process.env['QA_PLAN_PROTOTYPE_PORT'] ?? 0), '127.0.0.1', () => {
    const address = server.address()
    if (address !== null && typeof address !== 'string') {
      process.stdout.write(
        [
          `Split view: http://127.0.0.1:${address.port}/split`,
          `Live view: http://127.0.0.1:${address.port}/watch`,
          'Open the live view in your local browser; do not route it through a remote or CUA browser service.',
          `Completed bundle: http://127.0.0.1:${address.port}/export`,
          '',
        ].join('\n')
      )
    }
  })
  const shutdown = (): void => {
    server.close(() => {
      store?.close()
      process.exit(0)
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
