/**
 * Shared QA plan server.
 *   node .agents/skills/my-qa-pr-run/scripts/live-plan-server.mjs <plan.json> <local-app-url>
 */
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { exportRun } from './export-run.mjs'
import { findLiveViewport, LIVE_VIEWPORTS } from './live-viewports.mjs'

const skillDir = fileURLToPath(new URL('..', import.meta.url))
const repoDir = resolve(skillDir, '../../..')
const usage = 'Usage: live-plan-server.mjs <plan.json> <local-app-url> [--resume <run-dir>]\n'
const args = process.argv.slice(2)
const refuse = (message) => {
  process.stderr.write(`${message ? message + '\n' : ''}${usage}`)
  process.exit(64)
}
if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
  process.stdout.write(usage)
  process.exit(0)
}
const resume = args.length === 4 && args[2] === '--resume' ? args[3] : undefined
if ((args.length !== 2 && !resume) || args.slice(0, 2).some(arg => arg.startsWith('-')) || resume?.startsWith('-')) refuse('')
const input = args[0]
let site
try {
  site = new URL(args[1])
} catch {
  refuse(`Not a URL: ${args[1]}`)
}
if (site.protocol !== 'http:' || site.username || site.password || !['localhost', '127.0.0.1'].includes(site.hostname)) refuse('The app URL must be local')
const siteUrl = site.toString()
const siteAttr = siteUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
const { validateQaPlan, renderQaPlan } = await import('./run-module.mjs')
const rawPlan = await readFile(input, 'utf8')
let plan = validateQaPlan(JSON.parse(rawPlan))
if (resume && !plan.execution) refuse('Resume requires a structured execution plan')
const structured = Boolean(plan.execution)
const store = structured ? (await import('./run-store.mjs')).openRun({
  plan, raw: rawPlan, appUrl: siteUrl, resume, runtimeIdentity: process.env.QA_RUN_RUNTIME_IDENTITY
}) : null
const runId = store?.identity.runId ?? randomUUID().slice(0, 8)
if (store) plan = store.plan()
const checkIds = new Map()
const checkKeys = new Set()
const keysForIds = new Map()
function indexChecks() {
  plan.sections.forEach((section, si) => section.checks.forEach((check, ii) => {
    const key = `${si}-${ii}`
    checkIds.set(key, check.id)
    checkKeys.add(key)
    keysForIds.set(check.id, key)
  }))
}
indexChecks()
const template = store ? await readFile(join(repoDir, '.agents/skills/my-qa-test-plan/template.html'), 'utf8') : null
let baseHtml
if (store) {
  baseHtml = renderQaPlan(plan, template, runId, 'run')
} else {
  const scratch = await mkdtemp(join(tmpdir(), 'qa-live-prototype-'))
  try {
    const output = join(scratch, 'plan.html')
    const rendered = spawnSync(join(repoDir, 'bin/qa-plan'), ['render', '--input', input, '--output', output], { encoding: 'utf8' })
    if (rendered.status !== 0) throw new Error(rendered.stderr || 'Could not render plan')
    baseHtml = await readFile(output, 'utf8')
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
const resultState = () => Object.fromEntries([...checkIds].map(([key, id]) => [key, store.combined(id)]))
let sharedState = store ? resultState() : {}
let sharedRecommendations = store?.snapshot().recommendations ?? ''
let version = 0
let saveFault = false
const conflictedWriters = new Set()
let liveFrame = null
let liveVersion = 0
let liveMessage = 'Waiting for the isolated browser'
let liveViewport = null
let requestedViewport = null
const assets = new Map(store?.snapshot().assets.map(asset => [asset.id, {
  id: asset.id, checkKey: keysForIds.get(asset.checkId), name: asset.name, type: asset.mediaType, bytes: store.readAsset(asset)
}]) ?? [])
const attachmentList = () => Object.fromEntries([...checkKeys].map(key => [key, [...assets].filter(([, asset]) => asset.checkKey === key).map(([id, asset]) => ({ id, name: asset.name, type: asset.type }))]))
const mediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm'])
function hasMediaSignature(type, bytes) {
  if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  if (type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
  if (type === 'image/webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  if (type === 'video/mp4') return bytes.toString('ascii', 4, 8) === 'ftyp'
  return bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(0))
if (store) process.stdout.write(`Run directory: ${store.directory}\n`)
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
function sharedHtml() {
  const storageKeyLine = baseHtml.match(/^const STORAGE_KEY = '[^']*'$/m)?.[0]
  if (!storageKeyLine) throw new Error('Rendered plan is missing its storage key')
  return baseHtml.replace(storageKeyLine, `const STORAGE_KEY = 'qa-shared-${runId}'`).replace('</body>', `${injected}\n</body>`)
}
const viewportButtons = LIVE_VIEWPORTS.map(viewport => `<button type="button" data-viewport="${viewport.id}" aria-pressed="false">${viewport.label}<span>${viewport.width} × ${viewport.height}</span></button>`).join('')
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
  .replace('</style>', `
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
  </style>`)
  .replace(`<iframe title="Website under test" src="${siteAttr}"></iframe>`, `<section id="live-view" aria-label="Live isolated browser"><div id="live-toolbar"><span id="live-toolbar-label">Agent browser · Live view</span><div id="live-presets" role="group" aria-label="Isolated browser viewport">${viewportButtons}</div><span id="live-viewport-status" role="status">Waiting for browser</span><span id="live-status" role="status">Waiting for the isolated browser</span></div><div id="live-stage"><img id="live-frame" alt="Website under test in the isolated agent browser" hidden><p id="live-placeholder">Waiting for the isolated browser to start…</p></div></section>`)
  .replace('</script></body></html>', `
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
  </script></body></html>`)
const server = createServer(async (request, response) => {
  const url = new URL(request.url || '/', 'http://localhost')
  const send = (status, body, type = 'application/json') => {
    response.writeHead(status, { 'content-type': type.startsWith('image/') || type.startsWith('video/') ? type : `${type}; charset=utf-8`, 'cache-control': 'no-store' })
    response.end(body)
  }
  const address = server.address()
  if (!address || typeof address === 'string' || request.headers.host !== `127.0.0.1:${address.port}`) return send(403, JSON.stringify({ error: 'invalid_host' }))
  if (request.method === 'GET' && url.pathname === '/favicon.svg') return send(200, "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🧪</text></svg>", 'image/svg+xml')
  if (request.method === 'GET' && url.pathname === '/') return send(200, sharedHtml(), 'text/html')
  if (request.method === 'GET' && url.pathname === '/split') return send(200, splitHtml, 'text/html')
  if (request.method === 'GET' && url.pathname === '/watch') return send(200, watchHtml, 'text/html')
  if (request.method === 'GET' && url.pathname === '/live/status') return send(200, JSON.stringify({ version: liveVersion, message: liveMessage, ready: Boolean(liveFrame), viewport: liveViewport, requestedViewport }))
  if (request.method === 'GET' && url.pathname === '/live/viewport') return send(200, JSON.stringify({ request: requestedViewport }))
  if (request.method === 'POST' && url.pathname === '/live/viewport') {
    if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'application/json') return send(403, JSON.stringify({ error: 'same_origin_required' }))
    if (!liveFrame) return send(409, JSON.stringify({ error: 'browser_not_ready' }))
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 1024) { request.resume(); return send(413, JSON.stringify({ error: 'too_large' })) }
      }
      const value = JSON.parse(body)
      const preset = value && typeof value === 'object' ? findLiveViewport(value.preset) : undefined
      if (!preset) return send(400, JSON.stringify({ error: 'invalid_viewport' }))
      if (requestedViewport) return send(409, JSON.stringify({ error: 'viewport_change_pending' }))
      requestedViewport = { id: randomUUID(), preset: preset.id, label: preset.label }
      return send(202, JSON.stringify({ requestId: requestedViewport.id }))
    } catch { return send(400, JSON.stringify({ error: 'invalid_json' })) }
  }
  if (request.method === 'GET' && url.pathname === '/live/frame') return liveFrame ? send(200, liveFrame, 'image/jpeg') : send(404, JSON.stringify({ error: 'no_frame' }))
  if (request.method === 'POST' && url.pathname === '/live/frame') {
    if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'image/jpeg') return send(403, JSON.stringify({ error: 'same_origin_required' }))
    const message = url.searchParams.get('message') || 'Viewing the isolated browser'
    if (message.length > 160) return send(400, JSON.stringify({ error: 'invalid_message' }))
    const width = Number(url.searchParams.get('width'))
    const height = Number(url.searchParams.get('height'))
    const requestId = url.searchParams.get('requestId')
    if (!Number.isSafeInteger(width) || width < 320 || width > 1920 || !Number.isSafeInteger(height) || height < 240 || height > 1200) return send(400, JSON.stringify({ error: 'invalid_viewport' }))
    if (requestedViewport && requestId === requestedViewport.id) {
      const preset = findLiveViewport(requestedViewport.preset)
      if (!preset || width !== preset.width || height !== preset.height) return send(409, JSON.stringify({ error: 'viewport_mismatch' }))
      requestedViewport = null
    }
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 2_000_000) return send(413, JSON.stringify({ error: 'too_large' }))
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    if (!hasMediaSignature('image/jpeg', bytes)) return send(400, JSON.stringify({ error: 'invalid_frame' }))
    liveFrame = bytes
    liveMessage = message
    liveViewport = { width, height }
    liveVersion += 1
    return send(200, JSON.stringify({ version: liveVersion }))
  }
  if (store && request.method === 'GET' && url.pathname === '/run') {
    return send(200, JSON.stringify({ identity: store.identity, ...store.snapshot() }))
  }
  if (store && request.method === 'GET' && url.pathname === '/run/summary') {
    try { return send(200, JSON.stringify(store.summary())) }
    catch { return send(500, JSON.stringify({ error: 'summary_write_failed' })) }
  }
  if (store && request.method === 'POST' && url.pathname === '/run/events') {
    if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'application/json') return send(403, JSON.stringify({ error: 'same_origin_required' }))
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 500000) return send(413, JSON.stringify({ error: 'too_large' }))
      }
      const value = JSON.parse(body)
      if (!['result', 'prerequisite', 'review', 'coverage', 'supplement', 'timing', 'publication-selection', 'publication'].includes(value?.type)) {
        return send(400, JSON.stringify({ error: 'unsupported_event' }))
      }
      const event = store.record(value)
      if (event.type === 'supplement') {
        plan = store.plan()
        indexChecks()
        baseHtml = renderQaPlan(plan, template, runId, 'run')
      }
      if (!['timing', 'publication'].includes(event.type)) {
        sharedState = resultState()
        version += 1
      }
      return send(200, JSON.stringify({ version, event }))
    } catch (error) {
      return send(400, JSON.stringify({ error: 'invalid_event', reason: error instanceof Error ? error.message : 'Event refused' }))
    }
  }
  if (request.method === 'GET' && url.pathname === '/state') return send(200, JSON.stringify({ structured, appOrigin: site.origin, version, checkCount: checkIds.size, state: sharedState, recommendations: sharedRecommendations, attachments: attachmentList() }))
  if (request.method === 'GET' && url.pathname === '/export') {
    if (!store) return send(409, JSON.stringify({ error: 'export_blocked', reason: 'A pull request export requires a structured execution plan.' }))
    try {
      if (saveFault || conflictedWriters.size) throw new Error('A shared edit conflicted or failed; reload, reconcile, and save the plan before export')
      const startedAt = new Date().toISOString()
      const started = performance.now()
      store?.assertComplete()
      const existing = store?.snapshot().bundleSha256
      let bytes
      if (existing) {
        bytes = store.readBundle(existing)
      } else {
        const versionAtStart = version
        const result = await exportRun({ baseHtml, plan, state: sharedState, recommendations: sharedRecommendations,
          assets: [...assets.values()], runId, execution: store?.snapshot() })
        if (store && versionAtStart !== version) throw new Error('The run changed during export. Download again.')
        const alreadyExported = store?.snapshot().bundleSha256
        bytes = alreadyExported ? store.readBundle(alreadyExported) : result.bytes
        if (!alreadyExported) store?.saveBundle(bytes)
      }
      if (store) {
        store.record({ type: 'timing', phase: 'export', operation: existing ? 'download' : 'build',
          startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - started, outcome: 'ok' })
        store.summary()
      }
      const name = `qa-pr-${plan.pr.number}-${plan.pr.headSha.slice(0, 8)}-${runId}.zip`
      response.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${name}"`, 'content-length': bytes.length, 'cache-control': 'no-store' })
      return response.end(bytes)
    } catch (error) {
      return send(409, JSON.stringify({ error: 'export_blocked', reason: error instanceof Error ? error.message : 'Unknown export error' }))
    }
  }
  if (url.pathname.startsWith('/asset/')) {
    const id = url.pathname.slice('/asset/'.length)
    const asset = assets.get(id)
    if (!asset) return send(404, JSON.stringify({ error: 'not_found' }))
    if (request.method === 'GET') return send(200, asset.bytes, asset.type)
    if (request.method === 'DELETE') {
      if (request.headers.origin !== `http://${request.headers.host}`) return send(403, JSON.stringify({ error: 'same_origin_required' }))
      try { store?.record({ type: 'remove-asset', id }) }
      catch (error) { return send(409, JSON.stringify({ error: 'asset_in_use', reason: error.message })) }
      assets.delete(id)
      version += 1
      return send(200, JSON.stringify({ version }))
    }
  }
  if (request.method === 'POST' && url.pathname === '/asset') {
    if (request.headers.origin !== `http://${request.headers.host}`) return send(403, JSON.stringify({ error: 'same_origin_required' }))
    const checkKey = url.searchParams.has('checkId') ? keysForIds.get(url.searchParams.get('checkId')) : url.searchParams.get('check')
    const name = url.searchParams.get('name')
    const type = request.headers['content-type']
    if (!checkKeys.has(checkKey) || !name || name.length > 120 || !mediaTypes.has(type) || assets.size >= 50) return send(400, JSON.stringify({ error: 'invalid_asset' }))
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 20_000_000) return send(413, JSON.stringify({ error: 'too_large' }))
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    if (!hasMediaSignature(type, bytes)) return send(400, JSON.stringify({ error: 'invalid_media' }))
    if ([...assets.values()].reduce((total, asset) => total + asset.bytes.length, bytes.length) > 100_000_000) return send(413, JSON.stringify({ error: 'too_many_assets' }))
    const id = randomUUID()
    try { store?.addAsset({ id, checkId: checkIds.get(checkKey), leg: url.searchParams.get('leg'), name, type, bytes }) }
    catch (error) { return send(409, JSON.stringify({ error: 'asset_not_saved', reason: error.message })) }
    assets.set(id, { id, checkKey, name, type, bytes })
    version += 1
    return send(200, JSON.stringify({ id, version }))
  }
  if (request.method === 'POST' && url.pathname === '/state') {
    if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'application/json') return send(403, JSON.stringify({ error: 'same_origin_required' }))
    try {
      let body = ''
      for await (const chunk of request) {
        body += chunk
        if (body.length > 500000) { saveFault = true; return send(413, JSON.stringify({ error: 'too_large' })) }
      }
      const value = JSON.parse(body)
      const entries = value.state && typeof value.state === 'object' && !Array.isArray(value.state) ? Object.entries(value.state) : null
      const valid = entries && entries.every(([key, entry]) =>
        checkKeys.has(key) && entry && typeof entry === 'object' &&
        ['pass', 'fail', 'blocked', 'needs-human', ''].includes(entry.verdict) &&
        typeof entry.notes === 'string' && (store || entry.notes.length <= 2000))
      if (!valid || typeof value.recommendations !== 'string' || value.recommendations.length > 2000 || !Number.isInteger(value.version) || typeof value.writer !== 'string' || !/^[A-Za-z0-9-]{8,80}$/.test(value.writer)) {
        saveFault = true
        return send(400, JSON.stringify({ error: 'invalid_state' }))
      }
      if (value.version !== version) {
        conflictedWriters.add(value.writer)
        return send(409, JSON.stringify({ error: 'stale_version', version }))
      }
      if (store) {
        if (value.recommendations !== sharedRecommendations) store.record({ type: 'recommendations', text: value.recommendations })
      } else {
        sharedState = value.state
      }
      sharedRecommendations = value.recommendations
      conflictedWriters.delete(value.writer)
      saveFault = false
      version += 1
      return send(200, JSON.stringify({ version }))
    } catch (error) { saveFault = true; return send(400, JSON.stringify({ error: 'invalid_state', reason: error.message })) }
  }
  send(404, JSON.stringify({ error: 'not_found' }))
})
server.listen(Number(process.env.QA_PLAN_PROTOTYPE_PORT || 0), '127.0.0.1', () => {
  const address = server.address()
  if (address && typeof address !== 'string') process.stdout.write(`Split view: http://127.0.0.1:${address.port}/split\nLive view: http://127.0.0.1:${address.port}/watch\nCompleted bundle: http://127.0.0.1:${address.port}/export\n`)
})
