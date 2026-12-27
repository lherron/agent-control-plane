import { writeLogLine } from 'acp-core'
import { messageWithImages } from '../c2/message-images.js'
import { ThreadRequestError } from '../c2/thread-records.js'

import { AcpHttpError } from '../http.js'
import {
  type UpstreamResponse,
  UpstreamTooLargeError,
  loopbackUpstreamRefusal,
  upstreamHop,
} from '../loopback-upstream.js'
import { isRecord } from '../parsers/body.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'

const MAX_BODY_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
const LEAD_ID = /^[A-Za-z0-9_.:-]{1,128}$/
// Jobhunt's wording and job ids are UUIDs; some seeded ones are not random, so check shape only.
const UUID = /^[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}$/
const NO_STORE = { 'cache-control': 'no-store' }

type RouteSpec = {
  /** Upstream path; `:id` is replaced with the validated route parameter. */
  upstream: string
  id?: { pattern: RegExp; label: string }
  /** Pass a 200 `application/pdf` reply through as bytes. */
  pdf?: true
}
const leadId = { pattern: LEAD_ID, label: 'lead id' }
const wordingId = { pattern: UUID, label: 'wording id' }
const jobId = { pattern: UUID, label: 'job id' }
const ROUTES = {
  triage: { upstream: '/api/hunt/mobile/triage' },
  lead: { upstream: '/api/hunt/mobile/leads/:id', id: leadId },
  decision: { upstream: '/api/hunt/mobile/leads/:id/decision', id: leadId },
  ask: { upstream: '/api/hunt/leads/:id/ask', id: leadId },
  summary: { upstream: '/api/hunt/mobile/summary' },
  wordings: { upstream: '/api/hunt/mobile/wordings' },
  wording: { upstream: '/api/hunt/mobile/wordings/:id', id: wordingId },
  wordingDecision: { upstream: '/api/hunt/mobile/wordings/:id/decision', id: wordingId },
  resumes: { upstream: '/api/hunt/mobile/resumes' },
  resume: { upstream: '/api/hunt/mobile/resumes/:id', id: jobId },
  resumePdf: { upstream: '/api/hunt/mobile/resumes/:id/pdf', id: jobId, pdf: true },
} as const satisfies Record<string, RouteSpec>

type Route = keyof typeof ROUTES
export type JobhuntOptions = {
  baseUrl?: string | undefined
  /** Dependency injection for tests; production deadlines are not environment knobs. */
  getDeadlineMs?: number | undefined
  postDeadlineMs?: number | undefined
}
export type JobhuntConfig = {
  baseUrl: URL | undefined
  disabledReason: string | undefined
  getDeadlineMs: number
  postDeadlineMs: number
}

export function resolveJobhuntConfig(options: JobhuntOptions = {}): JobhuntConfig {
  let baseUrl: URL | undefined
  let disabledReason: string | undefined
  try {
    baseUrl = new URL(options.baseUrl ?? process.env['ACP_JOBHUNT_URL'] ?? 'http://127.0.0.1:18455')
    if (loopbackUpstreamRefusal(baseUrl) !== undefined) {
      disabledReason = 'Jobhunt upstream must name a loopback HTTP host without credentials'
      baseUrl = undefined
    }
  } catch {
    disabledReason = 'Invalid Jobhunt upstream URL'
  }
  if (disabledReason !== undefined) {
    writeLogLine({
      level: 'warn',
      component: 'mobile-jobhunt',
      event: 'jobhunt.disabled',
      data: { reason: disabledReason },
    })
  }
  return {
    baseUrl,
    disabledReason,
    getDeadlineMs: options.getDeadlineMs ?? 10_000,
    postDeadlineMs: options.postDeadlineMs ?? 30_000,
  }
}

async function postBody(
  request: Request
): Promise<{ body: Buffer; parsed: Record<string, unknown> }> {
  const reader = request.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader !== undefined) {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_BODY_BYTES) {
          void reader.cancel().catch(() => {})
          throw new AcpHttpError(413, 'invalid_request', 'POST body exceeds 64 KiB')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
  }
  const body = Buffer.concat(chunks)
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    throw new AcpHttpError(400, 'invalid_request', 'POST body must be a JSON object')
  }
  if (!isRecord(parsed)) {
    throw new AcpHttpError(400, 'invalid_request', 'POST body must be a JSON object')
  }
  return { body, parsed }
}

function handler(route: Route): RouteHandler {
  return async (context: RouteContext) => {
    const started = performance.now()
    const post = context.request.method === 'POST'
    let outcome: number | string = 'invalid_request'
    const fail = (
      status: number,
      code: string,
      message: string,
      details: Record<string, unknown> = {}
    ) => {
      outcome = code
      return Response.json({ error: { code, message, details } }, { status, headers: NO_STORE })
    }
    try {
      const spec: RouteSpec = ROUTES[route]
      const id = context.params['id'] ?? context.params['jobId']
      if (spec.id !== undefined && (id === undefined || !spec.id.pattern.test(id))) {
        return fail(400, 'invalid_request', `Invalid ${spec.id.label}`)
      }
      const input = post ? await postBody(context.request) : undefined
      let body = input?.body
      if (route === 'ask' && input && 'imageUploadIds' in input.parsed) {
        const question = input.parsed['question']
        if (typeof question !== 'string' || !question.trim())
          return fail(400, 'invalid_request', 'A question is required.', { submitted: false })
        try {
          const text = await messageWithImages(
            context.deps,
            input.parsed,
            'agent:jobhunt:project:jobhunt:task:primary/lane:main',
            question
          )
          body = Buffer.from(JSON.stringify({ question: text }))
        } catch (error) {
          if (!(error instanceof ThreadRequestError)) throw error
          return fail(error.status, error.message, 'Could not attach photos to this question.', {
            submitted: false,
          })
        }
      }
      const config = context.deps.jobhuntConfig
      if (config.baseUrl === undefined) {
        return fail(
          503,
          'gateway_jobhunt_unavailable',
          'Jobhunt is unavailable',
          post ? { submitted: false } : {}
        )
      }
      const path = spec.upstream.replace(':id', id ?? '') + context.url.search
      let upstream: UpstreamResponse
      try {
        upstream = await upstreamHop({
          base: config.baseUrl,
          path,
          method: context.request.method,
          headers: {
            'Content-Type': 'application/json',
            Accept: spec.pdf ? 'application/pdf, application/json' : 'application/json',
          },
          body,
          deadlineMs: post ? config.postDeadlineMs : config.getDeadlineMs,
          maxResponseBytes: MAX_RESPONSE_BYTES,
        })
      } catch (error) {
        if (error instanceof UpstreamTooLargeError) {
          return fail(
            502,
            post ? 'gateway_jobhunt_uncertain' : 'gateway_jobhunt_bad_response',
            'Jobhunt returned a response over 10 MiB',
            post ? { submitted: 'unknown' } : {}
          )
        }
        // ECONNREFUSED means no connection was established, hence no bytes sent.
        // Every other transport failure is conservative about a possibly applied write.
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
          return fail(
            503,
            'gateway_jobhunt_unavailable',
            'Jobhunt is unavailable',
            post ? { submitted: false } : {}
          )
        }
        return fail(
          504,
          post ? 'gateway_jobhunt_uncertain' : 'gateway_jobhunt_timeout',
          'Jobhunt did not complete its response',
          post ? { submitted: 'unknown' } : {}
        )
      }
      const contentType = upstream.headers['content-type']
      if (
        spec.pdf &&
        upstream.status === 200 &&
        contentType?.split(';')[0]?.trim().toLowerCase() === 'application/pdf'
      ) {
        outcome = upstream.status
        const source = upstream.headers['x-resume-source']
        return new Response(upstream.body, {
          status: 200,
          headers: {
            ...NO_STORE,
            'content-type': contentType,
            ...(typeof source === 'string' ? { 'x-resume-source': source } : {}),
          },
        })
      }
      try {
        JSON.parse(upstream.body.toString('utf8'))
      } catch {
        return fail(
          502,
          post ? 'gateway_jobhunt_uncertain' : 'gateway_jobhunt_bad_response',
          'Jobhunt returned a non-JSON response',
          post ? { submitted: 'unknown', status: upstream.status } : {}
        )
      }
      outcome = upstream.status
      return new Response(upstream.body, {
        status: upstream.status,
        headers: { ...NO_STORE, 'content-type': 'application/json' },
      })
    } catch (error) {
      if (error instanceof AcpHttpError) return fail(error.status, error.code, error.message)
      throw error
    } finally {
      writeLogLine({
        level: 'info',
        component: 'mobile-jobhunt',
        event: 'jobhunt.forward',
        data: { route, outcome, durationMs: performance.now() - started },
      })
    }
  }
}

export const handleJobhuntTriage = handler('triage')
export const handleJobhuntLead = handler('lead')
export const handleJobhuntDecision = handler('decision')
export const handleJobhuntAsk = handler('ask')
export const handleJobhuntSummary = handler('summary')
export const handleJobhuntWordings = handler('wordings')
export const handleJobhuntWording = handler('wording')
export const handleJobhuntWordingDecision = handler('wordingDecision')
export const handleJobhuntResumes = handler('resumes')
export const handleJobhuntResume = handler('resume')
export const handleJobhuntResumePdf = handler('resumePdf')
