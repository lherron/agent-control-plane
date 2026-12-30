import { constants } from 'node:fs'
import { copyFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { writeLogLine } from 'acp-core'
import type { HrcLifecycleEvent } from 'hrc-core'
import { DEFAULT_INTERFACE_MEDIA_STATE_DIR } from './attachments.js'
import type { AcpHrcClient, ResolvedAcpServerDeps } from './deps.js'
import { followLifecycle } from './follow-lifecycle.js'
import {
  checkoutReader,
  fileTargets,
  inspectAllowedFile,
  inspectFile,
  isPictureOrClip,
  messageContent,
} from './mobile-message-files.js'

/**
 * Seats delete and save over the pictures they look at. The gateway keeps an APFS clone of each
 * one as it is viewed, which takes no space until the original goes.
 */
const folder = join(DEFAULT_INTERFACE_MEDIA_STATE_DIR, 'viewed-pictures')
// HRC prunes a turn's events after 14 days.
const KEEP_MS = 14 * 24 * 60 * 60 * 1000
const DISK_CEILING = 10 * 1024 ** 3
const SWEEP_INTERVAL_MS = 60 * 60 * 1000
// Events to look back over after a start or a break in the stream.
const CATCH_UP = 200
const kinds = ['turn.tool_call', 'turn.tool_result', 'turn.message']

type PictureEvent = { hostSessionId: string; hrcSeq: number }

function keptPath(event: PictureEvent, index: number, target: string) {
  if (!/^[\w-]+$/.test(event.hostSessionId)) return
  return join(
    folder,
    `${event.hostSessionId}.${event.hrcSeq}.${index}${extname(target).toLowerCase()}`
  )
}

/** `inspectFile`, answered from the kept copy when the original is gone or was saved over. */
export async function inspectViewedFile(
  event: PictureEvent,
  index: number,
  ...[target, scopeRef, checkouts, mode, viewedAt]: Parameters<typeof inspectFile>
): ReturnType<typeof inspectFile> {
  const live = await inspectFile(target, scopeRef, checkouts, mode, viewedAt)
  if (live.info.status !== 'missing' && live.info.status !== 'changed') return live
  const path = isPictureOrClip(target) && keptPath(event, index, target)
  if (!path) return live
  const kept = await inspectAllowedFile(path, scopeRef, checkouts, mode)
  return kept.info.status === 'ready' ? kept : live
}

async function keep(
  hrc: AcpHrcClient,
  client: ResolvedAcpServerDeps['workClient'],
  event: HrcLifecycleEvent
) {
  const targets = fileTargets(
    event.eventKind,
    event.payload,
    messageContent(event.payload) ?? '',
    event.ts
  )
  if (!targets.some(({ target }) => isPictureOrClip(target))) return
  // Known by host here means this machine ran the seat, so the path names a file on this machine.
  const record = await hrc.getSession(event.hostSessionId)
  if (record.scopeRef !== event.scopeRef) return
  const checkouts = checkoutReader(client)
  for (const [index, { target }] of targets.entries()) {
    const path = isPictureOrClip(target) && keptPath(event, index, target)
    if (!path) continue
    // Inspected again after the clone, so a write in between can't be kept as what was viewed.
    const inspect = () => inspectFile(target, record.scopeRef, checkouts, 'metadata', event.ts)
    const { info, path: source } = await inspect()
    if (info.status !== 'ready' || !source) continue
    try {
      await copyFile(source, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    if ((await inspect()).info.status !== 'ready') await unlink(path)
  }
}

async function sweep() {
  const files = await Promise.all(
    (await readdir(folder)).map(async (name) => {
      const path = join(folder, name)
      const { ctimeMs, size } = await stat(path)
      return { path, keptAt: ctimeMs, size }
    })
  )
  files.sort((a, b) => b.keptAt - a.keptAt)
  let total = 0
  for (const { path, keptAt, size } of files) {
    total += size
    if (total > DISK_CEILING || Date.now() - keptAt > KEEP_MS) await unlink(path)
  }
}

export function startViewedPictures(
  hrc: AcpHrcClient,
  client: ResolvedAcpServerDeps['workClient']
): () => void {
  const abort = new AbortController()
  const warn = (event: string) => (error: unknown) =>
    writeLogLine({
      level: 'warn',
      component: 'viewed-pictures',
      event,
      data: { error: String(error) },
    })
  // One at a time, in event order.
  let work: Promise<unknown> = mkdir(folder, { recursive: true, mode: 0o700 })
  const enqueue = (event: string, step: () => Promise<void>) => {
    work = work.then(step).catch(warn(event))
  }
  let last = 0
  const take = (event: HrcLifecycleEvent) => {
    last = Math.max(last, event.hrcSeq)
    if (kinds.includes(event.eventKind)) enqueue('keep_failed', () => keep(hrc, client, event))
  }
  void followLifecycle(hrc, abort.signal, {
    async ready() {
      // The stream reopens at the current head, so read what passed while it was down.
      const { events } = await hrc.tailEvents({ limit: CATCH_UP, eventKind: kinds })
      for (const event of events) if (event.hrcSeq > last) take(event)
    },
    event: take,
    replaced: () => {
      last = 0
    },
    down: warn('stream_down'),
  })
  enqueue('sweep_failed', sweep)
  const timer = setInterval(() => enqueue('sweep_failed', sweep), SWEEP_INTERVAL_MS)
  timer.unref()
  return () => {
    abort.abort()
    clearInterval(timer)
  }
}
