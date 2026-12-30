import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { type FileHandle, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { parseScopeRef } from 'agent-scope'
import { SAXParser } from 'parse5-sax-parser'
import { mapLimit } from './c2/map-limit.js'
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
  status:
    | 'ready'
    | 'missing'
    | 'changed'
    | 'too_large'
    | 'unsupported'
    | 'remote'
    | 'denied'
    | 'pending'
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
    /^ {0,3}(?:`{3,}|~{3,})[^\n]*|^ {4}[^\n]*|\\.|`+|!?\[([^\]\n]{0,256})\]\([ \t]*(<[^>\n]{1,2048}>|(?:[^\s()<>]|\([^()\s]{1,128}\)){1,2048})(?:[ \t]+"[^"\n]{0,256}")?\)/gm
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

const picture = /\.(?:png|jpe?g|gif|webp)$/i
const clip = /\.(?:mp4|mov)$/i

/**
 * The files one tool event opened or showed. A Codex image_view result keeps only the path.
 * Neon's read_file result has no path, so its call names the image. render_image and
 * SendUserFile name what they show in their call. Other extensions never become files a
 * phone can fetch.
 */
export function toolFilePaths(eventKind: string | undefined, payload: unknown): string[] {
  if (!isRecord(payload)) return []
  const toolName = payload['toolName']
  if (eventKind === 'turn.tool_call') {
    const input = payload['input']
    if (!isRecord(input)) return []
    if (toolName === 'read_file') {
      const path = readNonBlankStringField(input, 'Path')
      return path && picture.test(path) ? [path] : []
    }
    const shown =
      toolName === 'mcp__console-defaults__render_image'
        ? [input['path']]
        : toolName === 'SendUserFile' && Array.isArray(input['files'])
          ? input['files']
          : []
    return shown
      .filter(
        (path): path is string =>
          typeof path === 'string' && (picture.test(path) || clip.test(path))
      )
      .slice(0, 32)
  }
  if (eventKind !== 'turn.tool_result' || toolName !== 'image_view' || payload['isError'] === true)
    return []
  const result = payload['result']
  if (!isRecord(result) || !isRecord(result['details'])) return []
  const path = readNonBlankStringField(result['details'], 'path')
  return path && !clip.test(path) ? [path] : []
}

const root = join(homedir(), 'praesidium')
const artifacts = join(root, 'var/wrkq-artifacts')

const scratch = join(root, 'var/scratch')
const worktrees = join(root, 'under-construction')
// Neon writes what it makes for a conversation here. The rest of its home holds settings,
// logs and transcripts, so nothing beside this folder is served.
const neonFiles = new RegExp(
  `^${RegExp.escape(join(root, 'var/spaces-repo/antigravity-homes'))}/[0-9a-f]{64}/antigravity-cli/brain/[0-9a-f-]{36}(?=/)`
)
// Codex keeps the pictures it makes for a conversation here, beside its settings and logs.
const codexPictures = new RegExp(
  `^(?:(?:${RegExp.escape(join(root, 'var/spaces-repo/codex-homes'))}/[-a-zA-Z0-9_]+|${RegExp.escape(join(homedir(), '.codex'))})/generated_images|${RegExp.escape(join(homedir(), '.codex/visualizations'))}/\\d{4}/\\d{2}/\\d{2})/[0-9a-f-]{36}(?=/)`
)

// launchd may omit TMPDIR. Trust only Darwin's per-user temp directory.
function darwinTempRoot() {
  if (process.platform !== 'darwin') return
  const result = spawnSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' })
  const dir = result.stdout?.trim().replace(/^\/private\//, '/')
  if (result.status === 0 && /^\/var\/folders\/[a-z0-9_-]+\/[a-z0-9_-]+\/T\/$/i.test(dir))
    return `/private${dir.slice(0, -1)}`
  return
}
const tempRoots = ['/private/tmp', darwinTempRoot()]

// Canonicalize registry entries only. A registered alias may point at a
// checkout under clients/. The message must name the actual checkout path.
export async function canonicalCheckouts(
  entries: readonly { slug?: string | null | undefined; root?: string | null | undefined }[]
) {
  const paths = await mapLimit(entries, 8, async (entry) => {
    const path = entry.root?.replace(/^~(?=\/)/, homedir())
    if (!path?.startsWith(`${root}/`)) return
    const dir = await realpath(path).catch(() => undefined)
    if (dir?.startsWith(`${root}/`)) return { slug: entry.slug, dir }
    return
  })
  return paths.filter((entry) => entry !== undefined)
}

type Checkouts = () => ReturnType<typeof canonicalCheckouts>

function excluded(part: string, media: boolean) {
  // A folder of key frames, not of key material.
  if (media && /^keys?$/i.test(part)) return false
  return (
    !/^[-a-zA-Z0-9_ ()+.@,]+$/.test(part) ||
    part.startsWith('.') ||
    /^(?:node_modules|secrets?|private[-_ ]?keys?|keys?|private|releases?|hrc-runtime-releases|under-construction)$/i.test(
      part
    ) ||
    /^(?:credentials|id_rsa|id_ed25519|id_ecdsa)|\.(?:pem|key|p12|pfx|crt|cer)$/i.test(part)
  )
}

async function allowedPath(
  target: string,
  scopeRef: string,
  checkouts: Checkouts
): Promise<string | undefined> {
  let path = target.replace(/^file:\/\/(?=\/)/i, '')
  const media = picture.test(path) || clip.test(path)
  // Agents link shared folders relative to their checkout, wherever that is.
  path = path.replace(/^(?:\.\.?\/)*(?=var\/(?:wrkq-artifacts|state)\/)/, `${root}/`)
  if (!path.startsWith('/')) {
    const { projectId } = parseScopeRef(scopeRef)
    if (!projectId) return
    const checkout = (await checkouts()).find((entry) => entry.slug === projectId)
    if (!checkout) return
    // Preserve every component for validation before join can normalize it.
    path = `${checkout.dir}/${path.replace(/^\.\//, '')}`
  }
  // Expand only the two Darwin aliases. Never normalize a message path before validation.
  path = path.replace(/^\/(?=tmp\/|var\/folders\/)/, '/private/')
  const flat =
    tempRoots.find((dir) => dir && path.startsWith(`${dir}/`)) ??
    neonFiles.exec(path)?.[0] ??
    (media ? codexPictures.exec(path)?.[0] : undefined)
  const base =
    flat ?? [artifacts, scratch, worktrees].find((dir) => path.startsWith(`${dir}/`)) ?? root
  if (!path.startsWith(`${base}/`)) return
  const parts = path.slice(base.length + 1).split('/')
  if (parts.length < (flat ? 1 : 2) || parts.some((part) => excluded(part, media))) return
  const name = parts.at(-1) ?? ''
  if (
    /\.(?:json|toml|ya?ml|txt|log|csv|tsv|jsonl|out|md|markdown)$/i.test(name) &&
    /(?:^|[._ -])(?:credentials?|tokens?|secrets?|passwords?|passwd|private|keys?|auth|config)(?:[._ -]|$)/i.test(
      name
    )
  )
    return

  if (base === root) {
    const roots = await checkouts()
    if (/^var$/i.test(parts[0] ?? '') && /^(?:state|logs|run)$/i.test(parts[1] ?? '')) {
      // Projects keep renders in var/state/<slug>. Services keep databases and sign-ins beside them.
      const render =
        media && parts.length > 3 && parts[1] === 'state' && roots.some((r) => r.slug === parts[2])
      return render ? join(root, ...parts) : undefined
    }
    if (
      !roots.some(
        ({ dir }) => dir.toLowerCase() !== `${root}/var`.toLowerCase() && path.startsWith(`${dir}/`)
      )
    )
      return
  }
  return join(base, ...parts)
}

const types = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.json', 'application/json'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
])
const plainNames = new Set(['justfile', 'Makefile', 'Dockerfile'])
const plain =
  /^\.(txt|log|csv|tsv|jsonl|out|rs|swift|ts|tsx|js|jsx|mjs|cjs|py|go|rb|c|cpp|cc|h|hpp|java|kt|sh|css|sql|yaml|yml|toml)$/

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

/** A clip's displayed size from its first sized track header. Undefined when it isn't cheap to find. */
async function clipDimensions(handle: FileHandle, size: number): Promise<number[] | undefined> {
  // A box is its size, its type, then its content. Size 1 puts a 64-bit size after the type.
  const box = (b: Buffer, at: number, end: number) => {
    if (at + 8 > end) return
    const wide = b.readUInt32BE(at) === 1
    if (wide && at + 16 > end) return
    const length = wide ? Number(b.readBigUInt64BE(at + 8)) : b.readUInt32BE(at) || end - at
    const start = wide ? 16 : 8
    if (length < start) return
    return { type: b.toString('latin1', at + 4, at + 8), start, length }
  }
  let offset = 0
  for (let n = 0; n < 32 && offset < size; n++) {
    const head = Buffer.alloc(16)
    const { bytesRead } = await handle.read(head, 0, 16, offset)
    const top = box(head, 0, bytesRead)
    if (!top) return
    if (top.type !== 'moov') {
      offset += head.readUInt32BE(0) === 0 ? size : top.length
      continue
    }
    const left = head.readUInt32BE(0) === 0 ? size - offset : top.length
    const moov = Buffer.alloc(Math.min(left, size - offset, 256 * 1024))
    const { bytesRead: got } = await handle.read(moov, 0, moov.length, offset)
    for (let at = top.start; at < got; ) {
      const track = box(moov, at, got)
      if (!track) return
      const end = Math.min(at + track.length, got)
      for (let inner = at + track.start; track.type === 'trak' && inner < end; ) {
        const header = box(moov, inner, end)
        if (!header) break
        if (header.type === 'tkhd') {
          const body = inner + header.start
          // Version 1 has 64-bit times. The matrix comes 36 bytes before the size.
          const sizeAt = body + (moov[body] === 1 ? 88 : 76)
          if (sizeAt + 8 > Math.min(inner + header.length, end)) break
          const width = Math.round(moov.readUInt32BE(sizeAt) / 65536)
          const height = Math.round(moov.readUInt32BE(sizeAt + 4) / 65536)
          const turned = moov.readInt32BE(sizeAt - 36) === 0 && moov.readInt32BE(sizeAt - 32) !== 0
          if (width && height) return turned ? [height, width] : [width, height]
          break
        }
        inner += header.length
      }
      at += track.length
    }
    return
  }
  return
}

const MiB = 1024 * 1024
const htmlLimit = 25 * MiB

type ImageBudget = { readsLeft: number; encodedSpace: number }

function localImagePath(src: string, directory: string) {
  const value = src.trim()
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^file:\/\/\//i.test(value)) return
  try {
    // URL resolution or join would erase parent components before allowedPath sees them.
    const path = decodeURIComponent(value.split(/[?#]/, 1)[0] ?? '').replace(
      /^file:\/\/(?=\/)/i,
      ''
    )
    if (!path || path.startsWith('//')) return
    return path.startsWith('/') ? path : `${directory}/${path.replace(/^\.\//, '')}`
  } catch {
    return
  }
}

async function embedImages(
  source: Buffer<ArrayBuffer>,
  path: string,
  scopeRef: string,
  checkouts: Checkouts
) {
  // Multi-MiB self-contained pages are common. Avoid materializing their
  // data URLs as JS parser tokens when no img needs a substitution.
  if (source.length > MiB) {
    let candidate = false
    new HTMLRewriter()
      .on('img[src]', {
        element(element) {
          if (!candidate && !/^data:/i.test(element.getAttribute('src')?.trim() ?? ''))
            candidate = true
        },
      })
      .transform(source.buffer)
    if (!candidate) return source
  }

  // Source offsets let us splice only src, without serializing the rest of the page.
  const html = source.toString('utf8')
  const directory = dirname(path)
  const candidates: { target: string; startOffset: number; endOffset: number }[] = []
  const parser = new SAXParser({ sourceCodeLocationInfo: true })
  parser.on('startTag', ({ tagName, attrs, sourceCodeLocation }) => {
    if (tagName !== 'img') return
    // SAX types expose the base token location even on start tags.
    const location = (
      sourceCodeLocation as {
        attrs?: { src?: { startOffset: number; endOffset: number } }
      } | null
    )?.attrs?.src
    const src = attrs.find((attr) => attr.name === 'src')?.value
    if (!location || !src) return
    const target = localImagePath(src, directory)
    if (!target) return
    candidates.push({ target, startOffset: location.startOffset, endOffset: location.endOffset })
    if (candidates.length === 128) parser.stop()
  })
  parser.end(html)

  const budget = { readsLeft: htmlLimit, encodedSpace: 0 }
  const parts: string[] = []
  let offset = 0
  let bytes = source.length
  for (const { target, startOffset, endOffset } of candidates) {
    const replaced = Buffer.byteLength(html.slice(startOffset, endOffset))
    budget.encodedSpace = htmlLimit - bytes + replaced - 'src=""'.length
    const { data, info } = await inspectFile(target, scopeRef, checkouts, budget)
    if (!data) continue
    const attr = `src="data:${info.mime};base64,${data.toString('base64')}"`
    bytes += attr.length - replaced
    parts.push(html.slice(offset, startOffset), attr)
    offset = endOffset
  }
  if (!parts.length) return source
  parts.push(html.slice(offset))
  return Buffer.from(parts.join(''))
}

function writtenSince(stat: { mtimeMs: number; ctimeMs: number }, viewedAt: string | undefined) {
  // An unreadable time compares false, so it counts as changed.
  return (
    viewedAt !== undefined &&
    !(Math.max(stat.mtimeMs, stat.ctimeMs) <= new Date(viewedAt).getTime())
  )
}

// Darwin sys/fcntl.h. O_NOFOLLOW alone protects only the last component.
const O_NOFOLLOW_ANY = 0x20000000
export async function inspectFile(
  target: string,
  scopeRef: string,
  checkouts: Checkouts,
  mode: 'metadata' | 'download' | ImageBudget = 'metadata',
  // Set for a file an agent viewed or showed: a later write means these aren't those bytes.
  viewedAt?: string
): Promise<{ info: FileInfo; data?: Buffer<ArrayBuffer> }> {
  try {
    const path = await allowedPath(target, scopeRef, checkouts)
    if (!path || process.platform !== 'darwin') return { info: { status: 'denied' } }
    const ext = extname(path).toLowerCase()
    const mime =
      types.get(ext) ??
      (plain.test(ext) || plainNames.has(basename(path)) ? 'text/plain' : undefined)
    if (!mime) return { info: { status: 'unsupported' } }
    const image = mime.startsWith('image/')
    const html = mime === 'text/html'
    const video = mime.startsWith('video/')
    if (!image && (typeof mode === 'object' || (viewedAt !== undefined && !video)))
      return { info: { status: 'unsupported' } }
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW_ANY)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.nlink !== 1) return { info: { status: 'denied' } }
      if (writtenSince(stat, viewedAt)) return { info: { status: 'changed' } }
      if (stat.size > (video ? 64 : image || html ? 10 : 1) * MiB)
        return { info: { status: 'too_large' } }
      if (typeof mode === 'object') {
        const encoded = `data:${mime};base64,`.length + 4 * Math.ceil(stat.size / 3)
        if (stat.size > mode.readsLeft || encoded > mode.encodedSpace)
          return { info: { status: 'too_large' } }
        // Failed validation and short reads still consume the reserved work.
        mode.readsLeft -= stat.size
      }
      // The start of a picture or clip is enough to describe it.
      const prefix = mode !== 'metadata' ? undefined : video ? 12 : image ? 256 * 1024 : undefined
      const data = Buffer.alloc(Math.min(stat.size, prefix ?? stat.size))
      let offset = 0
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
        if (!bytesRead) return { info: { status: 'missing' } }
        offset += bytesRead
      }
      if (viewedAt !== undefined && writtenSince(await handle.stat(), viewedAt))
        return { info: { status: 'changed' } }
      const info: FileInfo = { status: 'ready', mime, bytes: stat.size }
      if (image) {
        const [width, height] = dimensions(data, mime) ?? []
        if (!width || !height)
          return { info: { status: data.length < stat.size ? 'pending' : 'unsupported' } }
        if (width * height > 40000000) return { info: { status: 'too_large' } }
        Object.assign(info, { width, height })
      } else if (video) {
        if (data.length < 12 || data.toString('latin1', 4, 8) !== 'ftyp')
          return { info: { status: 'unsupported' } }
        const [width, height] =
          (mode === 'metadata' && (await clipDimensions(handle, stat.size))) || []
        if (width && height) Object.assign(info, { width, height })
      } else {
        if (data.includes(0)) return { info: { status: 'unsupported' } }
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(data)
        } catch {
          return { info: { status: 'unsupported' } }
        }
      }
      if (mode === 'metadata') return { info }
      if (html) return { info, data: await embedImages(data, path, scopeRef, checkouts) }
      return { info, data }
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
