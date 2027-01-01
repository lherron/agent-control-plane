import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import type { WorkClient } from '@wrkq/client'
import { loadThreadEvidence } from './thread-extensions.js'
import { type Thread, ThreadRequestError, missingThreadRecord } from './thread-records.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'
import { citedSources, sourceKey } from './thread-workspace-sources.js'

const MIME: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}
const TEXT_CAP = 64 * 1024
const IMAGE_CAP = 2 * 1024 * 1024
const ENTRY_LIMIT = 4096

function unavailable(): never {
  throw new ThreadRequestError('source_unavailable', 404)
}

function validSegments(segments: string[]): boolean {
  return (
    segments.length <= 32 &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment.length <= 255 &&
        segment !== '.' &&
        segment !== '..' &&
        !/[\\/]/.test(segment) &&
        !Array.from(segment).some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
}

function decodePath(path: string): string[] {
  if (path.length > 4096) return unavailable()
  try {
    const segments = path.split('/').map((segment) => decodeURIComponent(segment))
    if (validSegments(segments)) return segments
  } catch {
    return unavailable()
  }
  return unavailable()
}

function content(path: string, sizeBytes: number) {
  const contentType = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
  const cap = contentType.startsWith('text/')
    ? TEXT_CAP
    : contentType.startsWith('image/')
      ? IMAGE_CAP
      : 0
  return {
    cap,
    artifact: {
      path,
      sizeBytes,
      contentType,
      preview: !cap ? 'unsupported' : sizeBytes > cap ? 'too_large' : 'inline',
    },
  }
}

function within(root: string, path: string): boolean {
  const child = relative(root, path)
  return Boolean(child && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

function artifactMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'ENXIO'].includes(code ?? '')
}

async function artifactRoot(
  work: WorkClient,
  thread: Thread,
  id: string,
  observedTask?: Thread,
  cited = false
) {
  if (!/^[TW]-\d{5,}$/.test(id)) return unavailable()
  if (!cited && !thread.covers?.tasks?.includes(id)) return unavailable()
  try {
    const owner = observedTask ?? (await work.wrkq.task.show({ task: id }))
    if (owner.id !== id) return unavailable()
    const view = await work.call<{ id: string; artifact_dir?: string }>('wrkq.task.catView', {
      task: id,
      includeComments: false,
    })
    if (view.id !== id || !view.artifact_dir || !isAbsolute(view.artifact_dir)) return unavailable()
    const rootStats = await lstat(view.artifact_dir)
    if (!rootStats.isDirectory()) return unavailable()
    return await realpath(view.artifact_dir)
  } catch (error) {
    if (artifactMissing(error) || missingThreadRecord(error)) return unavailable()
    throw error
  }
}

async function fileAt(root: string, segments: string[]) {
  let candidate = root
  for (const segment of segments) {
    candidate = join(candidate, segment)
    if ((await lstat(candidate)).isSymbolicLink()) return unavailable()
  }
  const path = await realpath(candidate)
  if (!within(root, path) || path !== candidate) return unavailable()
  const stat = await lstat(path)
  if (!stat.isFile() || (stat.mode & 0o111) !== 0) return unavailable()
  return { path, stat }
}

async function filesystem<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (artifactMissing(error)) return unavailable()
    throw error
  }
}

function artifactCursor(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 4096 && validSegments(value.split('/'))
    ? value
    : null
}

export async function listThreadArtifacts(
  work: WorkClient,
  thread: Thread,
  id: string,
  cursor: string | null
) {
  const after = workspaceCursor(`artifacts/${id}`, thread.id, cursor, artifactCursor)
  const root = await artifactRoot(work, thread, id)
  return filesystem(async () => {
    const artifacts: ReturnType<typeof content>['artifact'][] = []
    let visited = 0
    async function walk(segments: string[]) {
      const folder = join(root, ...segments)
      if ((await realpath(folder)) !== folder) return unavailable()
      for await (const entry of await opendir(folder)) {
        if (++visited > ENTRY_LIMIT) throw new ThreadRequestError('artifact_listing_limit', 422)
        const child = [...segments, entry.name]
        if (!validSegments(child) || entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          await walk(child)
        } else if (entry.isFile()) {
          const stat = await lstat(join(root, ...child))
          if (stat.isFile() && (stat.mode & 0o111) === 0) {
            const path = child.join('/')
            if (!after || path > after) artifacts.push(content(path, stat.size).artifact)
          }
        }
      }
    }
    await walk([])
    artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const items = artifacts.slice(0, 50)
    return {
      ok: true,
      artifacts: items,
      nextCursor:
        artifacts.length > 50
          ? encodeWorkspaceCursor(`artifacts/${id}`, thread.id, items.at(-1)?.path)
          : null,
    }
  })
}

function validImage(type: string, bytes: Buffer): boolean {
  switch (type) {
    case 'image/png':
      return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case 'image/jpeg':
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case 'image/gif':
      return ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
    case 'image/webp':
      return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
    default:
      return false
  }
}

function previewable(type: string, bytes: Buffer): boolean {
  if (!type.startsWith('text/')) return validImage(type, bytes)
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return !text.includes('\0') && !/^\s*<(?:!doctype\s+html|html|svg|script|\?xml)\b/i.test(text)
  } catch {
    return false
  }
}

/** One of the thread's own results names this file, whose task isn't linked. */
async function citesArtifact(work: WorkClient, thread: Thread, ref: string) {
  const { outputs } = await loadThreadEvidence(work, thread)
  return citedSources(outputs).has(sourceKey({ kind: 'artifact', ref }))
}

export async function readThreadArtifact(
  work: WorkClient,
  thread: Thread,
  id: string,
  rawPath: string
) {
  const segments = decodePath(rawPath)
  const linked = thread.covers?.tasks?.includes(id)
  const root = await artifactRoot(
    work,
    thread,
    id,
    undefined,
    !linked && (await citesArtifact(work, thread, `${id}:${segments.join('/')}`))
  )
  return filesystem(async () => {
    const { path, stat } = await fileAt(root, segments)
    const name = segments.join('/')
    const { cap, artifact } = content(name, stat.size)
    if (!cap) return Response.json({ ok: false, outcome: 'unsupported', artifact }, { status: 415 })
    if (stat.size > cap) return Response.json({ ok: true, outcome: 'too_large', artifact })
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = await file.stat()
      const checked = await fileAt(root, segments)
      if (
        !current.isFile() ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        checked.stat.dev !== current.dev ||
        checked.stat.ino !== current.ino
      )
        return unavailable()
      if (current.size > cap)
        return Response.json({
          ok: true,
          outcome: 'too_large',
          artifact: content(name, current.size).artifact,
        })
      const bytes = Buffer.alloc(cap + 1)
      let size = 0
      while (size < bytes.length) {
        const result = await file.read(bytes, size, bytes.length - size, size)
        if (!result.bytesRead) break
        size += result.bytesRead
      }
      if (size > cap) {
        const final = await file.stat()
        return Response.json({
          ok: true,
          outcome: 'too_large',
          artifact: content(name, Math.max(size, final.size)).artifact,
        })
      }
      if (!previewable(artifact.contentType, bytes.subarray(0, size))) {
        return Response.json(
          { ok: false, outcome: 'unsupported', artifact: { ...artifact, preview: 'unsupported' } },
          { status: 415 }
        )
      }
      return new Response(new Uint8Array(bytes.subarray(0, size)), {
        headers: {
          'content-type':
            artifact.contentType +
            (artifact.contentType.startsWith('text/') ? '; charset=utf-8' : ''),
          'x-content-type-options': 'nosniff',
        },
      })
    } finally {
      await file.close()
    }
  })
}

export async function threadArtifactExists(
  work: WorkClient,
  thread: Thread,
  ref: string,
  observedTask?: Thread,
  cited = false
) {
  const colon = ref.indexOf(':')
  if (colon < 0) return false
  const segments = ref.slice(colon + 1).split('/')
  if (!validSegments(segments)) return false
  try {
    const root = await artifactRoot(work, thread, ref.slice(0, colon), observedTask, cited)
    return Boolean(await fileAt(root, segments))
  } catch (error) {
    if (artifactMissing(error) || (error instanceof ThreadRequestError && error.status === 404))
      return false
    throw error
  }
}
