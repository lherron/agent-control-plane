import type { MobileWidgetSummary } from 'acp-state-store'

import type { WidgetHubEvent } from '../mobile-widgets/hub.js'
import { refusalStatus } from '../mobile-widgets/widgets-client.js'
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
  const client = ws.data.deps.widgetsClient

  // Events flow while the first snapshot is in flight; hold this
  // subscription's events until it lands, then send only the newer ones,
  // so a phone never sees revision N+1 before the snapshot of revision N.
  let disposed = false
  let holding = true
  let initialSeq = -1
  const held: Array<{ event: WidgetHubEvent; catalog?: MobileWidgetSummary[] }> = []

  const deliver = (event: WidgetHubEvent, catalog?: MobileWidgetSummary[]): void => {
    if (event.seq <= initialSeq) return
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
  }

  const sendCatalog = async (): Promise<number> => {
    const answer = await client.list({})
    if (!disposed) {
      sendMobileJsonEnvelope(ws, {
        type: 'widget.catalog',
        id,
        seq: answer.seq,
        widgets: answer.widgets,
      })
    }
    return answer.seq
  }
  const sendSnapshot = async (): Promise<number> => {
    if (widgetId === null) return -1
    const answer = await client.get(widgetId)
    if (!disposed) {
      sendMobileJsonEnvelope(ws, {
        type: 'widget.snapshot',
        id,
        seq: answer.seq,
        widget: answer.widget,
      })
    }
    return answer.seq
  }
  const sendInitial = async (): Promise<void> => {
    try {
      initialSeq = widgetId === null ? await sendCatalog() : await sendSnapshot()
    } catch (error) {
      const refusal = refusalStatus(error)
      if (widgetId !== null && refusal.status === 404) {
        sendErrorFrame(ws, id, 'widget_not_found', `widget ${widgetId} not found`)
      } else {
        sendErrorFrame(ws, id, refusal.code, refusal.error)
      }
    } finally {
      holding = false
      for (const item of held.splice(0)) {
        if (!disposed) deliver(item.event, item.catalog)
      }
    }
  }
  void sendInitial()

  const disposeEvents = hub.subscribe((event: WidgetHubEvent, catalog?: MobileWidgetSummary[]) => {
    if (holding) {
      held.push({ event, ...(catalog !== undefined ? { catalog } : {}) })
      return
    }
    deliver(event, catalog)
  })
  // A module restart does not close phone sockets: on reset, resend a fresh
  // catalog or snapshot so the phone rebuilds from the new epoch.
  const disposeReset = hub.subscribeReset(() => {
    void (widgetId === null ? sendCatalog() : sendSnapshot()).catch(() => undefined)
  })
  const dispose = () => {
    disposed = true
    held.length = 0
    disposeEvents()
    disposeReset()
  }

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
  const widgetId = url.searchParams.get('widgetId')?.trim() || null
  if (url.searchParams.get('auto') !== 'false') {
    subscribe(ws, { id: 'default', ...(widgetId ? { widgetId } : {}) })
  } else {
    void ws.data.deps.widgetsClient
      .list({})
      .then((answer) => {
        sendMobileJsonEnvelope(ws, {
          type: 'widget.ready',
          seq: answer.seq,
          count: answer.widgets.length,
        })
      })
      .catch((error: unknown) => {
        sendMobileJsonEnvelope(ws, {
          type: 'widget.ready',
          seq: hub.currentSeq(),
          count: 0,
          error: refusalStatus(error).error,
        })
      })
  }
}
