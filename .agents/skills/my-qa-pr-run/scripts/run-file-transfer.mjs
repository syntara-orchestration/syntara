import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_MAX_FILES = 8
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024
const FILE_SYSTEM = { mkdtemp, lstat, readFile, rm }

function displayFilename(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new Error('Downloaded file name is invalid')
  }
  const leaf = value.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const safe = leaf.normalize('NFKC').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+$/, '').slice(0, 120)
  return safe || 'download'
}

function storageExtension(filename) {
  const extension = extname(filename)
  return /^\.[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : '.bin'
}

function storageMimeType(filename) {
  if (extname(filename).toLowerCase() === '.json') return 'application/json'
  if (extname(filename).toLowerCase() === '.csv') return 'text/csv'
  if (extname(filename).toLowerCase() === '.txt') return 'text/plain'
  return 'application/octet-stream'
}

export async function createRunFileTransfer({
  temporaryRoot = tmpdir(),
  maxFiles = DEFAULT_MAX_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  idFactory = randomUUID,
  fileSystem = FILE_SYSTEM
} = {}) {
  if (typeof temporaryRoot !== 'string' || temporaryRoot.length === 0 ||
      !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 50 ||
      !Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1 ||
      !Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < maxFileBytes ||
      typeof idFactory !== 'function' ||
      !fileSystem || typeof fileSystem.mkdtemp !== 'function' ||
      typeof fileSystem.lstat !== 'function' || typeof fileSystem.readFile !== 'function' ||
      typeof fileSystem.rm !== 'function') {
    throw new Error('Browser file-transfer configuration is invalid')
  }

  const directory = await fileSystem.mkdtemp(join(temporaryRoot, 'qa-browser-transfer-'))
  const files = new Map()
  let totalBytes = 0
  let closed = false

  function assertOpen() {
    if (closed) throw new Error('Browser file-transfer session is closed')
  }

  function lookup(fileId) {
    assertOpen()
    if (typeof fileId !== 'string' || !UUID_PATTERN.test(fileId)) {
      throw new Error('A fileId returned by this browser session is required')
    }
    const record = files.get(fileId)
    if (!record) throw new Error('The fileId is not available in this browser session')
    return record
  }

  async function download(page, locator) {
    assertOpen()
    if (files.size >= maxFiles) throw new Error('This browser session reached its downloaded-file limit')
    if (!page || typeof page.waitForEvent !== 'function' || !locator || typeof locator.click !== 'function') {
      throw new Error('A visible app control and browser page are required to download a file')
    }

    const [downloaded] = await Promise.all([
      page.waitForEvent('download', { timeout: 10000 }),
      locator.click()
    ])
    if (!downloaded || typeof downloaded.suggestedFilename !== 'function' || typeof downloaded.saveAs !== 'function') {
      throw new Error('The app did not produce a usable file download')
    }

    const filename = displayFilename(downloaded.suggestedFilename())
    const fileId = idFactory()
    if (typeof fileId !== 'string' || !UUID_PATTERN.test(fileId) || files.has(fileId)) {
      throw new Error('The browser file-transfer ID generator returned an invalid ID')
    }
    const path = join(directory, `${fileId}${storageExtension(filename)}`)
    let stored = false
    try {
      await downloaded.saveAs(path)
      const info = await fileSystem.lstat(path)
      if (info.isSymbolicLink() || !info.isFile()) throw new Error('Downloaded file is not a regular file')
      if (info.size > maxFileBytes || totalBytes + info.size > maxTotalBytes) {
        throw new Error('Downloaded file exceeds the browser session size limit')
      }
      const record = { path, filename, bytes: info.size }
      files.set(fileId, record)
      totalBytes += info.size
      stored = true
      return { fileId, filename, bytes: info.size }
    } finally {
      if (!stored) await fileSystem.rm(path, { force: true }).catch(() => {})
    }
  }

  async function upload(page, locator, fileId) {
    const record = lookup(fileId)
    if (!page || typeof page.waitForEvent !== 'function' || !locator || typeof locator.click !== 'function') {
      throw new Error('A visible app control and browser page are required to upload a file')
    }
    const info = await fileSystem.lstat(record.path)
    if (info.isSymbolicLink() || !info.isFile() || info.size !== record.bytes || info.size > maxFileBytes) {
      throw new Error('The downloaded file changed; export it again before importing')
    }
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 10000 }),
      locator.click()
    ])
    if (!fileChooser || typeof fileChooser.setFiles !== 'function') {
      throw new Error('The visible app control did not open a file chooser')
    }
    const buffer = await fileSystem.readFile(record.path)
    await fileChooser.setFiles({
      name: record.filename,
      mimeType: storageMimeType(record.filename),
      buffer
    })
    return { fileId, filename: record.filename, bytes: record.bytes }
  }

  async function close() {
    if (closed) return
    closed = true
    files.clear()
    totalBytes = 0
    await fileSystem.rm(directory, { recursive: true, force: true })
  }

  return { download, upload, close }
}
