import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DEFAULT_MAX_FILES = 8
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024

/** File metadata needed to reject symlinks and enforce transfer size limits. */
export type FileInfo = {
  isSymbolicLink(): boolean
  isFile(): boolean
  readonly size: number
}

/** Minimal browser file chooser contract used to upload a transferred file. */
export type FileChooserLike = { setFiles(files: { name: string; mimeType: string; buffer: Buffer }): Promise<void> }
/** Minimal browser download contract used to save a transferred file. */
export type DownloadLike = { suggestedFilename(): string; saveAs(path: string): Promise<void> }
/** Browser locator contract used to trigger a download or file chooser. */
export type LocatorLike = { click(): Promise<void> }
/** Browser page contract for waiting on a download or file chooser event. */
export type PageLike = {
  waitForEvent(event: 'download' | 'filechooser', options?: { timeout?: number }): Promise<unknown>
}

/** Filesystem boundary used by a transfer session and injectable in tests. */
export type FileSystem = {
  mkdtemp(prefix: string): Promise<string>
  lstat(path: string): Promise<FileInfo>
  readFile(path: string): Promise<Buffer>
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

const FILE_SYSTEM: FileSystem = { mkdtemp, lstat, readFile, rm }

/** Limits and filesystem settings for one browser file-transfer session. */
export type FileTransferConfig = {
  readonly temporaryRoot?: string | undefined
  readonly maxFiles?: number | undefined
  readonly maxFileBytes?: number | undefined
  readonly maxTotalBytes?: number | undefined
  readonly idFactory?: (() => string) | undefined
  readonly fileSystem?: FileSystem | undefined
}

/** Safe metadata identifying a file held by a browser transfer session. */
export type TransferredFile = { readonly fileId: string; readonly filename: string; readonly bytes: number }

/** Operations available while a bounded browser file-transfer session is open. */
export type RunFileTransfer = {
  /** Save a browser download privately after checking its file type and per-session limits. */
  download(page: PageLike, locator: LocatorLike): Promise<TransferredFile>
  /** Recheck the saved file before passing its bytes to the browser's file chooser. */
  upload(page: PageLike, locator: LocatorLike, fileId: string): Promise<TransferredFile>
  /** Close the session and remove its private directory and file records. */
  close(): Promise<void>
}

type Record_ = { readonly path: string; readonly filename: string; readonly bytes: number }

/** Strip path components and unsafe characters before exposing a browser-provided name. */
function displayFilename(value: string): string {
  if (value.length < 1 || value.length > 512) throw new Error('Downloaded file name is invalid')
  const leaf = value.replaceAll('\\', '/').split('/').at(-1) ?? ''
  const safe = leaf
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+$/, '')
    .slice(0, 120)
  return safe.length > 0 ? safe : 'download'
}

/** Keep only short alphanumeric extensions when choosing the private storage path. */
function storageExtension(filename: string): string {
  const extension = extname(filename)
  return /^\.[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : '.bin'
}

/** Return a known text MIME type and treat all other uploaded files as binary. */
function storageMimeType(filename: string): string {
  const extension = extname(filename).toLowerCase()
  if (extension === '.json') return 'application/json'
  if (extension === '.csv') return 'text/csv'
  if (extension === '.txt') return 'text/plain'
  return 'application/octet-stream'
}

function isDownloadLike(value: unknown): value is DownloadLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'suggestedFilename' in value &&
    typeof value.suggestedFilename === 'function' &&
    'saveAs' in value &&
    typeof value.saveAs === 'function'
  )
}

function isFileChooserLike(value: unknown): value is FileChooserLike {
  return typeof value === 'object' && value !== null && 'setFiles' in value && typeof value.setFiles === 'function'
}

/** Create a bounded transfer session whose private temporary directory is removed by `close`. */
export async function createRunFileTransfer(config: FileTransferConfig = {}): Promise<RunFileTransfer> {
  const {
    temporaryRoot = tmpdir(),
    maxFiles = DEFAULT_MAX_FILES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
    idFactory = randomUUID,
    fileSystem = FILE_SYSTEM,
  } = config
  if (
    temporaryRoot.length === 0 ||
    !Number.isSafeInteger(maxFiles) ||
    maxFiles < 1 ||
    maxFiles > 50 ||
    !Number.isSafeInteger(maxFileBytes) ||
    maxFileBytes < 1 ||
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes < maxFileBytes
  ) {
    throw new Error('Browser file-transfer configuration is invalid')
  }

  const directory = await fileSystem.mkdtemp(join(temporaryRoot, 'qa-browser-transfer-'))
  const files = new Map<string, Record_>()
  let totalBytes = 0
  let closed = false

  function assertOpen(): void {
    if (closed) throw new Error('Browser file-transfer session is closed')
  }

  /** Require an opaque file ID created by this still-open session. */
  function lookup(fileId: string): Record_ {
    assertOpen()
    if (!UUID_PATTERN.test(fileId)) throw new Error('A fileId returned by this browser session is required')
    const record = files.get(fileId)
    if (record === undefined) throw new Error('The fileId is not available in this browser session')
    return record
  }

  async function download(page: PageLike, locator: LocatorLike): Promise<TransferredFile> {
    assertOpen()
    if (files.size >= maxFiles) throw new Error('This browser session reached its downloaded-file limit')
    const [downloaded] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), locator.click()])
    if (!isDownloadLike(downloaded)) throw new Error('The app did not produce a usable file download')

    const filename = displayFilename(downloaded.suggestedFilename())
    const fileId = idFactory()
    if (!UUID_PATTERN.test(fileId) || files.has(fileId)) {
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
      if (!stored) await fileSystem.rm(path, { force: true }).catch(() => undefined)
    }
  }

  async function upload(page: PageLike, locator: LocatorLike, fileId: string): Promise<TransferredFile> {
    const record = lookup(fileId)
    const info = await fileSystem.lstat(record.path)
    if (info.isSymbolicLink() || !info.isFile() || info.size !== record.bytes || info.size > maxFileBytes) {
      throw new Error('The downloaded file changed; export it again before importing')
    }
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), locator.click()])
    if (!isFileChooserLike(chooser)) throw new Error('The visible app control did not open a file chooser')
    const buffer = await fileSystem.readFile(record.path)
    await chooser.setFiles({ name: record.filename, mimeType: storageMimeType(record.filename), buffer })
    return { fileId, filename: record.filename, bytes: record.bytes }
  }

  async function close(): Promise<void> {
    if (closed) return
    closed = true
    files.clear()
    totalBytes = 0
    await fileSystem.rm(directory, { recursive: true, force: true })
  }

  return { download, upload, close }
}
