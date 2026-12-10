import { AcpHttpError, badRequest } from '../http.js'
import type { RouteHandler } from '../routing/route-context.js'
import { callQuota } from '../seat-restart-client.js'

export const handleMobileQuota: RouteHandler = async ({ url }) => {
  const values = url.searchParams.getAll('maxAge')
  const value = values[0]
  const maxAge = value === undefined ? undefined : Number(value)
  if (
    values.length > 1 ||
    (value !== undefined && !/^\d+$/.test(value)) ||
    (maxAge !== undefined && (maxAge < 10 || maxAge > 3600))
  ) {
    badRequest('maxAge must be a single integer from 10 to 3600 seconds')
  }

  let quota: Awaited<ReturnType<typeof callQuota>>
  try {
    quota = await callQuota(maxAge)
  } catch {
    throw new AcpHttpError(503, 'quota_unavailable', 'Subscription quota is unavailable')
  }
  return Response.json(quota, { headers: { 'Cache-Control': 'no-store' } })
}
