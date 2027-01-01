import { isIPv4 } from 'node:net'

import { type RequestPeer, isLoopbackPeer } from '../routing/peer.js'

/** Taskboard knows a retained answer by this header. Its one value is `registry`. */
export const FITKIT_STALE_HEADER = 'X-Fitkit-Stale'

const max3TailnetBind = '100.73.60.81'

const taskboardOrigins = new Set([
  'http://localhost:18450',
  'http://127.0.0.1:18450',
  'http://max3:18450',
  'http://max3.local:18450',
  'http://max3.tail53cc3b.ts.net:18450',
  'http://100.73.60.81:18450',
])

function isTailnetIpv4(input: string): boolean {
  const address = input.startsWith('::ffff:') ? input.slice('::ffff:'.length) : input
  if (!isIPv4(address)) return false
  const [first, second] = address.split('.').map(Number)
  return first === 100 && second !== undefined && second >= 64 && second < 128
}

export function admitsFitkitDesktop(
  bind: string | undefined,
  peer: RequestPeer | undefined
): boolean {
  if (bind === undefined || peer === undefined) return false
  if (isLoopbackPeer({ address: bind })) return isLoopbackPeer(peer)
  return bind === max3TailnetBind && isTailnetIpv4(peer.address)
}

export function fitkitDesktopDenied(): Response {
  return Response.json(
    {
      message: 'Fitkit reads require a local or tailnet ACP connection',
      details: { code: 'fitkit_peer_denied' },
    },
    { status: 403, headers: { Vary: 'Origin' } }
  )
}

export function withFitkitCors(request: Request, response: Response): Response {
  const headers = new Headers(response.headers)
  headers.append('Vary', 'Origin')
  const origin = request.headers.get('origin')
  if (origin !== null && taskboardOrigins.has(origin)) {
    headers.set('Access-Control-Allow-Origin', origin)
    if (headers.has(FITKIT_STALE_HEADER))
      headers.append('Access-Control-Expose-Headers', FITKIT_STALE_HEADER)
  }
  return new Response(response.body, { status: response.status, headers })
}

export function fitkitPreflight(
  request: Request,
  bind: string | undefined,
  peer: RequestPeer | undefined
): Response {
  if (!admitsFitkitDesktop(bind, peer)) return fitkitDesktopDenied()
  const origin = request.headers.get('origin')
  if (
    origin === null ||
    !taskboardOrigins.has(origin) ||
    request.headers.get('access-control-request-method') !== 'GET' ||
    (request.headers.get('access-control-request-headers') ?? '').trim() !== ''
  ) {
    return new Response(null, { status: 403, headers: { Vary: 'Origin' } })
  }
  return withFitkitCors(
    request,
    new Response(null, {
      status: 204,
      headers: { 'Access-Control-Allow-Methods': 'GET' },
    })
  )
}
