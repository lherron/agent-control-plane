import { mkdir, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeLogLine } from 'acp-core'

import { acpStateDir } from './state-dir.js'

import type { AttachmentRef } from 'acp-core'

export const DEFAULT_INTERFACE_MEDIA_STATE_DIR = process.env['ACP_MEDIA_STATE_DIR'] ?? acpStateDir()
export const DEFAULT_INTERFACE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

const MEDIA_SUBDIR = 'media'
const ATTACHMENTS_SUBDIR = 'attachments'

/** HTTP prefix that serves the inbound attachment spool (T-12176). */
export const MEDIA_ATTACHMENTS_ROUTE_PREFIX = '/v1/media/attachments'

/** `<stateDir>/media/attachments`: one subdirectory per spool id (Discord message id). */
export function attachmentSpoolRoot(stateDir: string | undefined): string {
  return join(stateDir ?? DEFAULT_INTERFACE_MEDIA_STATE_DIR, MEDIA_SUBDIR, ATTACHMENTS_SUBDIR)
}

/**
 * A spool path segment: the characters sanitizeFilename and Discord ids produce,
 * never starting with a dot, so `.`, `..` and hidden files cannot be named.
 */
const SPOOL_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,159}$/

export function isSpoolSegment(value: string): boolean {
  return SPOOL_SEGMENT.test(value)
}

/**
 * The URL another node fetches a spooled attachment from, or undefined when
 * `filePath` is not a `<spoolId>/<file>` entry of this server's spool (e.g. a
 * caller-supplied local file, which only exists on its own node).
 */
export function spooledAttachmentUrl(
  baseUrl: string | undefined,
  stateDir: string | undefined,
  filePath: string
): string | undefined {
  if (baseUrl === undefined) {
    return undefined
  }
  const parts = relative(attachmentSpoolRoot(stateDir), filePath).split(sep)
  if (parts.length !== 2 || !parts.every(isSpoolSegment)) {
    return undefined
  }
  const [spoolId, filename] = parts as [string, string]
  return `${baseUrl.replace(/\/+$/, '')}${MEDIA_ATTACHMENTS_ROUTE_PREFIX}/${encodeURIComponent(spoolId)}/${encodeURIComponent(filename)}`
}

type FetchLike = typeof fetch

export interface ResolveAttachmentOptions {
  stateDir?: string | undefined
  /** The spool subdirectory a download goes into. */
  spoolId: string
  maxBytes?: number | undefined
  fetchImpl?: FetchLike | undefined
}

export type ResolvedAttachment = AttachmentRef & {
  path: string
  /** ACP fetched this file into its spool, rather than finding it on disk. */
  downloaded: boolean
}

/** The attachment as a local file, or undefined (and a log line) when it can't be had. */
export async function resolveAttachment(
  attachment: AttachmentRef,
  options: ResolveAttachmentOptions
): Promise<ResolvedAttachment | undefined> {
  try {
    return await resolveAttachmentFile(attachment, options)
  } catch (error) {
    logAttachmentWarning('attachments.resolve.failed', 'Attachment resolution failed', {
      spoolId: options.spoolId,
      attachment,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

async function resolveAttachmentFile(
  attachment: AttachmentRef,
  options: ResolveAttachmentOptions
): Promise<ResolvedAttachment | undefined> {
  if (attachment.kind === 'file') {
    return resolveFileAttachment(attachment, options)
  }

  const filePath = normalizeFilePath(attachment.url)
  if (filePath !== undefined) {
    return resolveFileAttachment({ ...attachment, kind: 'file', path: filePath }, options)
  }

  if (attachment.url === undefined) {
    logAttachmentWarning('attachments.resolve.missing_url', 'URL attachment is missing a URL', {
      spoolId: options.spoolId,
      attachment,
    })
    return undefined
  }

  if (!isHttpUrl(attachment.url)) {
    logAttachmentWarning('attachments.resolve.unsupported_url', 'Attachment URL is not http(s)', {
      spoolId: options.spoolId,
      url: attachment.url,
    })
    return undefined
  }

  return downloadUrlAttachment(attachment, options)
}

async function resolveFileAttachment(
  attachment: AttachmentRef,
  options: ResolveAttachmentOptions
): Promise<ResolvedAttachment | undefined> {
  const filePath = normalizeFilePath(attachment.path ?? attachment.url)
  if (filePath === undefined) {
    logAttachmentWarning(
      'attachments.resolve.missing_file_path',
      'File attachment path is missing or not absolute',
      {
        spoolId: options.spoolId,
        attachment,
      }
    )
    return undefined
  }

  let stats: Awaited<ReturnType<typeof stat>>
  try {
    stats = await stat(filePath)
  } catch {
    logAttachmentWarning(
      'attachments.resolve.file_missing',
      'Attachment file path does not exist',
      {
        spoolId: options.spoolId,
        path: filePath,
      }
    )
    return undefined
  }

  if (!stats.isFile()) {
    logAttachmentWarning('attachments.resolve.not_file', 'Attachment path is not a regular file', {
      spoolId: options.spoolId,
      path: filePath,
    })
    return undefined
  }

  const maxBytes = resolveMaxBytes(options.maxBytes)
  if (stats.size > maxBytes) {
    logAttachmentWarning(
      'attachments.resolve.file_too_large',
      'Attachment file exceeds max bytes',
      {
        spoolId: options.spoolId,
        path: filePath,
        sizeBytes: stats.size,
        maxBytes,
      }
    )
    return undefined
  }

  return {
    kind: 'file',
    path: filePath,
    downloaded: false,
    ...(attachment.filename !== undefined
      ? { filename: sanitizeFilename(attachment.filename) }
      : {}),
    ...(attachment.contentType !== undefined ? { contentType: attachment.contentType } : {}),
    sizeBytes: attachment.sizeBytes ?? stats.size,
  }
}

async function downloadUrlAttachment(
  attachment: AttachmentRef,
  options: ResolveAttachmentOptions
): Promise<ResolvedAttachment | undefined> {
  const url = attachment.url
  if (url === undefined) {
    return undefined
  }

  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url)
  } catch (error) {
    logAttachmentWarning('attachments.download.failed', 'Failed to fetch attachment URL', {
      spoolId: options.spoolId,
      url,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }

  if (!response.ok) {
    logAttachmentWarning('attachments.download.bad_status', 'Attachment download returned non-OK', {
      spoolId: options.spoolId,
      url,
      status: response.status,
    })
    return undefined
  }

  if (response.body === null) {
    logAttachmentWarning(
      'attachments.download.no_body',
      'Attachment download response has no body',
      {
        spoolId: options.spoolId,
        url,
      }
    )
    return undefined
  }

  const maxBytes = resolveMaxBytes(options.maxBytes)
  const contentLength = parseContentLength(response.headers.get('content-length'))
  if (contentLength !== undefined && contentLength > maxBytes) {
    logAttachmentWarning(
      'attachments.download.content_length_too_large',
      'Attachment content-length exceeds max bytes',
      {
        spoolId: options.spoolId,
        url,
        sizeBytes: contentLength,
        maxBytes,
      }
    )
    return undefined
  }

  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim() || undefined
  const derivedName = deriveAttachmentName(attachment, response.headers.get('content-disposition'))
  const filename = ensureExtension(sanitizeFilename(derivedName ?? 'attachment'), contentType)
  const chunks: Uint8Array[] = []
  let sizeBytes = 0
  const reader = response.body.getReader()

  try {
    while (true) {
      const read = await reader.read()
      if (read.done) {
        break
      }
      sizeBytes += read.value.byteLength
      if (sizeBytes > maxBytes) {
        logAttachmentWarning(
          'attachments.download.body_too_large',
          'Attachment body exceeds max bytes',
          {
            spoolId: options.spoolId,
            url,
            sizeBytes,
            maxBytes,
          }
        )
        await reader.cancel()
        return undefined
      }
      chunks.push(read.value)
    }
  } finally {
    reader.releaseLock()
  }

  const attachmentsDir = join(attachmentSpoolRoot(options.stateDir), options.spoolId)
  await mkdir(attachmentsDir, { recursive: true })
  const filePath = await writeNewFile(attachmentsDir, filename, Buffer.concat(chunks, sizeBytes))

  writeLogLine({
    level: 'info',
    component: 'attachments',
    event: 'attachments.downloaded',
    data: { spoolId: options.spoolId, url, path: filePath, sizeBytes },
  })

  return {
    kind: 'file',
    path: filePath,
    downloaded: true,
    filename,
    ...(contentType !== undefined ? { contentType } : {}),
    sizeBytes,
  }
}

function normalizeFilePath(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') {
    return undefined
  }

  const trimmed = value.trim()
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed)
    } catch {
      return undefined
    }
  }

  return trimmed.startsWith('/') ? trimmed : undefined
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function sanitizeFilename(value: string): string {
  const base = basename(value.trim()) || 'attachment'
  const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '')
  const normalized =
    sanitized.length > 0 && sanitized !== '.' && sanitized !== '..' ? sanitized : 'attachment'
  return normalized.slice(0, 160)
}

function deriveAttachmentName(
  attachment: AttachmentRef,
  contentDisposition: string | null
): string | undefined {
  if (attachment.filename !== undefined) {
    return attachment.filename
  }

  if (contentDisposition !== null) {
    const dispositionName = parseContentDispositionFilename(contentDisposition)
    if (dispositionName !== undefined) {
      return dispositionName
    }
  }

  if (attachment.url !== undefined) {
    try {
      const pathBase = basename(new URL(attachment.url).pathname)
      if (pathBase.length > 0) {
        return pathBase
      }
    } catch {
      return undefined
    }
  }

  return undefined
}

function parseContentDispositionFilename(value: string): string | undefined {
  const utf8Match = value.match(/filename\*=UTF-8''([^;]+)/i)
  if (utf8Match?.[1] !== undefined) {
    try {
      return decodeURIComponent(utf8Match[1])
    } catch {
      return utf8Match[1]
    }
  }

  const asciiMatch = value.match(/filename="?([^";]+)"?/i)
  return asciiMatch?.[1]
}

function ensureExtension(filename: string, contentType: string | undefined): string {
  if (extname(filename) !== '') {
    return filename
  }

  return `${filename}${extensionFromContentType(contentType)}`
}

export function ensureAttachmentExtension(
  filename: string,
  contentType: string | undefined
): string {
  return ensureExtension(filename, contentType)
}

export function contentTypeFromFilename(filename: string): string | undefined {
  switch (extname(filename).toLowerCase()) {
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.gif':
      return 'image/gif'
    case '.webp':
      return 'image/webp'
    case '.svg':
      return 'image/svg+xml'
    case '.pdf':
      return 'application/pdf'
    case '.json':
      return 'application/json'
    case '.txt':
      return 'text/plain'
    default:
      return undefined
  }
}

export function extensionFromContentType(contentType: string | undefined): string {
  switch (contentType) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/svg+xml':
      return '.svg'
    case 'application/pdf':
      return '.pdf'
    case 'application/json':
      return '.json'
    case 'text/plain':
      return '.txt'
    default:
      return ''
  }
}

/** Save under `filename`, or under the first free `name-<n>`, never over another file. */
async function writeNewFile(
  directory: string,
  filename: string,
  bytes: Uint8Array
): Promise<string> {
  const extension = extname(filename)
  const stem = extension === '' ? filename : filename.slice(0, -extension.length)

  for (let index = 0; index < 1000; index += 1) {
    const candidate = join(directory, index === 0 ? filename : `${stem}-${index}${extension}`)
    try {
      await writeFile(candidate, bytes, { flag: 'wx' })
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  throw new Error(`could not allocate attachment filename for ${filename}`)
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null) {
    return undefined
  }

  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function resolveMaxBytes(configured: number | undefined): number {
  if (configured !== undefined) {
    return configured
  }

  const fromEnv = Number.parseInt(process.env['ACP_ATTACHMENT_MAX_BYTES'] ?? '', 10)
  return Number.isSafeInteger(fromEnv) && fromEnv > 0
    ? fromEnv
    : DEFAULT_INTERFACE_ATTACHMENT_MAX_BYTES
}

function logAttachmentWarning(
  event: string,
  message: string,
  data: Readonly<Record<string, unknown>>
): void {
  writeLogLine({ level: 'warn', component: 'attachments', event, data: { message, ...data } })
}
