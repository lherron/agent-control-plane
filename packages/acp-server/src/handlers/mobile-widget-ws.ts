import type { MobileWidgetSummary } from 'acp-state-store'

import type { WidgetHubEvent } from '../mobile-widgets/hub.js'
import { type MobileWebSocketLike, sendMobileJsonEnvelope } from './mobile-ws.js'

const WIDGET_SUBSCRIPTIONS_PER_SOCKET_MAX = 32

type SocketSub = {
  id: string
  widgetId: string | null // null = catalog subscription
  dispose: () => void
}

const sockets = new WeakMap<object, Map<string, SocketSub>>()

function subsOf(ws: MobileWebSocketLike): Map<string, SocketSub> {
  let map = sockets.get(ws.data)
  if (map === undefined) {
    map = new Map()
    sockets.set(ws.data, map)
  }
  return map
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function sendErrorFrame(ws: MobileWebSocketLike, id: unknown, code: string, message: string): void {
  sendMobileJsonEnvelope(ws, {
    type: 'widget.errorFrame',
    ...(typeof id === 'string' ? { id } : {}),
    error: { code, message },
  })
}

function subscribe(ws: MobileWebSocketLike, frame: Record<string, unknown>): void {
  const id = frame['id']
  if (typeof id !== 'string' || id === '') {
    sendErrorFrame(ws, id, 'invalid_request', 'widget.subscribe requires a non-empty string id')
    return
  }
  const map = subsOf(ws)
  if (map.has(id)) {
    map.get(id)?.dispose()
    map.delete(id)
  }
  if (map.size >= WIDGET_SUBSCRIPTIONS_PER_SOCKET_MAX) {
    sendErrorFrame(ws, id, 'invalid_request', 'too many open widget subscriptions')
    return
  }

  const rawWidgetId = frame['widgetId']
  const widgetId =
    rawWidgetId === undefined || rawWidgetId === null || rawWidgetId === '*' || rawWidgetId === ''
      ? null
      : typeof rawWidgetId === 'string'
        ? rawWidgetId
        : null

  if (rawWidgetId !== undefined && rawWidgetId !== null && typeof rawWidgetId !== 'string') {
    sendErrorFrame(ws, id, 'invalid_request', 'widgetId must be a string or omitted')
    return
  }

  const hub = ws.data.deps.widgetHub
  const repo = hub.repo(ws.data.deps)

  if (widgetId === null) {
    const widgets = repo.list()
    sendMobileJsonEnvelope(ws, {
      type: 'widget.catalog',
      id,
      seq: hub.currentSeq(),
      widgets,
    })
  } else {
    const snapshot = repo.get(widgetId)
    if (!snapshot) {
      sendErrorFrame(ws, id, 'widget_not_found', `widget ${widgetId} not found`)
      return
    }
    sendMobileJsonEnvelope(ws, {
      type: 'widget.snapshot',
      id,
      seq: hub.currentSeq(),
      widget: snapshot,
    })
  }

  const dispose = hub.subscribe((event: WidgetHubEvent, catalog?: MobileWidgetSummary[]) => {
    if (widgetId === null) {
      if (catalog !== undefined) {
        sendMobileJsonEnvelope(ws, {
          type: 'widget.catalog',
          id,
          seq: event.seq,
          widgets: catalog,
        })
      }
      return
    }
    if (event.widgetId !== widgetId) return
    sendMobileJsonEnvelope(ws, { ...event, id })
  })

  map.set(id, { id, widgetId, dispose })
}

function unsubscribe(ws: MobileWebSocketLike, frame: Record<string, unknown>): void {
  const id = frame['id']
  if (typeof id !== 'string' || id === '') return
  const map = subsOf(ws)
  const sub = map.get(id)
  if (!sub) return
  map.delete(id)
  sub.dispose()
}

/** Handles `widget.subscribe` / `widget.unsubscribe` frames. Returns `false` for non-widget frames. */
export function handleWidgetWebSocketFrame(ws: MobileWebSocketLike, frame: unknown): boolean {
  if (!isObject(frame)) return false
  if (frame['type'] === 'widget.subscribe') {
    subscribe(ws, frame)
    return true
  }
  if (frame['type'] === 'widget.unsubscribe') {
    unsubscribe(ws, frame)
    return true
  }
  return false
}

export function closeWidgetSubscriptions(ws: MobileWebSocketLike): void {
  const map = sockets.get(ws.data)
  if (!map) return
  for (const sub of map.values()) {
    sub.dispose()
  }
  map.clear()
  sockets.delete(ws.data)
}

export function openMobileWidgetStreamWebSocket(ws: MobileWebSocketLike, url: URL): void {
  const hub = ws.data.deps.widgetHub
  const repo = hub.repo(ws.data.deps)
  const widgetId = url.searchParams.get('widgetId')?.trim() || null
  if (url.searchParams.get('auto') !== 'false') {
    subscribe(ws, { id: 'default', ...(widgetId ? { widgetId } : {}) })
  } else {
    sendMobileJsonEnvelope(ws, {
      type: 'widget.ready',
      seq: hub.currentSeq(),
      count: repo.list().length,
    })
  }
}
