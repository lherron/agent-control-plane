import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { parseScopeRef } from 'agent-scope'
import type { HrcSessionRecord } from 'hrc-core'
import { matchesMobileImageSignature } from './mobile-image-signature.js'
import { isRecord, readNonBlankStringField } from './parsers/body.js'

export function messageContent(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined
  const direct =
    readNonBlankStringField(payload, 'text') ??
    readNonBlankStringField(payload, 'content') ??
    readNonBlankStringField(payload, 'message') ??
    readNonBlankStringField(payload, 'prompt') ??
    readNonBlankStringField(payload, 'summary') ??
    readNonBlankStringField(payload, 'output')
  if (direct !== undefined) return direct

  const message = payload['message']
  if (isRecord(message)) {
    const content = message['content']
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      const text = content
        .map((block) => (isRecord(block) ? readNonBlankStringField(block, 'text') : undefined))
        .filter((part): part is string => part !== undefined)
        .join('')
      if (text.trim().length > 0) return text
    }
  }
  return undefined
}

type Link = {
  index: number
  start: number
  length: number
  label: string
  line?: number
  target: string
}
type FileInfo = {
  status: 'ready' | 'missing' | 'too_large' | 'unsupported' | 'remote' | 'denied' | 'pending'
  mime?: string
  bytes?: number
  width?: number
  height?: number
}
export type MessageFile = Omit<Link, 'target'> &
  FileInfo & { hrcSeq: number; ledgerIncarnationId: string }

// A bounded subset of inline Markdown. String indices are UTF-16 offsets, including
// repeated destinations. Skip code and escaped openers without rewriting the text.
export function messageLinks(payload: unknown, text: string): Link[] {
  if (!isRecord(payload) || !text.includes('](')) return []
  const message = isRecord(payload['message']) ? payload['message'] : payload
  if (message['role'] !== 'assistant') return []
  const links: Link[] = []
  const tokens =
    /^ {0,3}(?:`{3,}|~{3,})[^\n]*|^ {4}[^\n]*|\\.|`+|!?\[([^\]\n]{0,256})\]\((<[^>\n]{1,2048}>|(?:[^\s()<>]|\([^()\s]{1,128}\)){1,2048})(?:[ \t]+"[^"\n]{0,256}")?\)/gm
  let fence = ''
  let code = ''
  for (const match of text.matchAll(tokens)) {
    const raw = match[0]
    if (match[1] === undefined) {
      const marker = raw.trimStart().match(/^(?:`{3,}|~{3,})/)?.[0]
      if (marker && (match.index === 0 || text[match.index - 1] === '\n')) {
        if (!fence) {
          fence = marker
          code = ''
        } else if (marker.startsWith(fence)) fence = ''
      } else if (!fence && raw.startsWith('`')) code = code === raw ? '' : code || raw
      continue
    }
    if (fence || code) continue
    const destination = match[2] ?? ''
    const value = destination.startsWith('<') ? destination.slice(1, -1) : destination
    if (
      !value ||
      value.startsWith('#') ||
      value.startsWith('//') ||
      (/^[a-z][a-z0-9+.-]*:/i.test(value) &&
        !/^file:/i.test(value) &&
        !/^[^:]+:\d+(?:#.*)?$/.test(value))
    )
      continue
    const [path = '', fragment] = value.split('#')
    let target = ''
    try {
      target = decodeURIComponent(path)
    } catch {
      /* malformed local target is denied */
    }
    const suffix = target.match(/:(\d+)$/)
    const line = Number(suffix?.[1] ?? fragment?.match(/^L(\d+)/)?.[1])
    if (suffix) target = target.slice(0, -suffix[0].length)
    links.push({
      index: links.length,
      start: match.index,
      length: raw.length,
      label: match[1],
      target,
      ...(Number.isSafeInteger(line) && line > 0 ? { line } : {}),
    })
    if (links.length === 32) break
  }
  return links
}

const root = join(homedir(), 'praesidium')
const artifacts = join(root, 'var/wrkq-artifacts')
function allowedPath(target: string, record: HrcSessionRecord): string | undefined {
  const path = target.replace(/^file:\/\/(?=\/)/i, '')
  let parts: string[]
  let base: string
  if (path.startsWith(`${artifacts}/`) || /^(?:\.\.?\/)*var\/wrkq-artifacts\//.test(path)) {
    base = artifacts
    parts = path
      .slice(path.indexOf('var/wrkq-artifacts/') + 'var/wrkq-artifacts/'.length)
      .split('/')
    if (!/^T-\d+$/.test(parts[0] ?? '') || parts.length < 2) return
  } else {
    const scope = parseScopeRef(record.scopeRef)
    if (
      !('projectId' in scope) ||
      !scope.projectId ||
      !/^[a-z0-9][a-z0-9_-]*$/i.test(scope.projectId) ||
      /^(var|node_modules|under-construction)$/i.test(scope.projectId)
    )
      return
    base = join(root, scope.projectId)
    if (record.lastAppliedIntentJson?.placement.cwd !== base || !path.startsWith(`${base}/`)) return
    parts = path.slice(base.length + 1).split('/')
  }
  if (
    parts.some(
      (p) =>
        !/^[-a-zA-Z0-9_ ()+.@,]+$/.test(p) ||
        p.startsWith('.') ||
        /node_modules|credentials?|secrets?|tokens?|password|passwd|private|keys?|auth\b|^config[.]/i.test(
          p
        )
    )
  )
    return
  return join(base, ...parts)
}

const types = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.json', 'application/json'],
])
const plain =
  /^\.(txt|log|rs|swift|ts|tsx|js|jsx|mjs|cjs|py|go|rb|c|cpp|cc|h|hpp|java|kt|sh|css|html|sql|yaml|yml|toml)$/

function dimensions(b: Buffer, mime: string): number[] | undefined {
  if (
    mime === 'image/png' &&
    matchesMobileImageSignature(b, 'image/png') &&
    b.toString('latin1', 12, 16) === 'IHDR'
  )
    return [b.readUInt32BE(16), b.readUInt32BE(20)]
  if (mime === 'image/gif' && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)))
    return [b.readUInt16LE(6), b.readUInt16LE(8)]
  if (
    mime === 'image/webp' &&
    b.toString('latin1', 0, 4) === 'RIFF' &&
    b.toString('latin1', 8, 12) === 'WEBP'
  ) {
    switch (b.toString('latin1', 12, 16)) {
      case 'VP8X':
        return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)]
      case 'VP8L':
        if (b[20] === 47)
          return [1 + (b.readUInt16LE(21) & 16383), 1 + ((b.readUInt32LE(21) >>> 14) & 16383)]
        break
      case 'VP8 ':
        if (b.readUIntBE(23, 3) === 0x9d012a)
          return [b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383]
    }
  }
  if (mime === 'image/jpeg' && matchesMobileImageSignature(b, 'image/jpeg')) {
    let i = 2
    while (i + 9 < b.length && b[i] === 255) {
      while (b[i] === 255) i++
      const marker = b.readUInt8(i++)
      const size = b.readUInt16BE(i)
      if (size < 2 || marker === 218 || marker === 217) break
      if (size >= 8 && marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker))
        return [b.readUInt16BE(i + 5), b.readUInt16BE(i + 3)]
      i += size
    }
  }
}

const MiB = 1024 * 1024
// Darwin sys/fcntl.h. O_NOFOLLOW alone protects only the last component.
const O_NOFOLLOW_ANY = 0x20000000
export async function inspectFile(
  target: string,
  record: HrcSessionRecord,
  download = false
): Promise<{ info: FileInfo; data?: Buffer<ArrayBuffer> }> {
  try {
    const path = allowedPath(target, record)
    if (!path || process.platform !== 'darwin') return { info: { status: 'denied' } }
    const ext = extname(path).toLowerCase()
    const mime = types.get(ext) ?? (plain.test(ext) ? 'text/plain' : undefined)
    if (!mime) return { info: { status: 'unsupported' } }
    const image = mime.startsWith('image/')
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1) return { info: { status: 'denied' } }
      if (stat.size > (image ? 10 : 1) * MiB) return { info: { status: 'too_large' } }
      const data = Buffer.alloc(image && !download ? Math.min(stat.size, 256 * 1024) : stat.size)
      let offset = 0
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
        if (!bytesRead) return { info: { status: 'missing' } }
        offset += bytesRead
      }
      const info: FileInfo = { status: 'ready', mime, bytes: stat.size }
      if (image) {
        const [width, height] = dimensions(data, mime) ?? []
        if (!width || !height)
          return { info: { status: data.length < stat.size ? 'pending' : 'unsupported' } }
        if (width * height > 40000000) return { info: { status: 'too_large' } }
        Object.assign(info, { width, height })
      } else {
        if (data.includes(0)) return { info: { status: 'unsupported' } }
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(data)
        } catch {
          return { info: { status: 'unsupported' } }
        }
      }
      return download ? { info, data } : { info }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      info: {
        status:
          code === 'ENOENT' || code === 'ENOTDIR'
            ? 'missing'
            : error instanceof RangeError
              ? 'unsupported'
              : 'denied',
      },
    }
  }
}
