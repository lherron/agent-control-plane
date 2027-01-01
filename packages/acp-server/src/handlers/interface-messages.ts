/**
 * `POST /v1/interface/messages`: a message from a bound Discord channel or thread becomes room
 * mail from Lance to the bound seat.
 *
 * wrkq keeps one envelope per key, so a repeated message is answered with the envelope it already
 * has, also when that envelope was sent by an ACP from before this module.
 */
import { rm } from 'node:fs/promises'
import { basename } from 'node:path'
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import type { InterfaceMessageAttachment } from 'acp-core'
import { formatScopeHandle, parseScopeRef } from 'agent-scope'
import { type ResolvedAttachment, resolveAttachment, spooledAttachmentUrl } from '../attachments.js'
import type { ResolvedAcpServerDeps } from '../deps.js'
import { AcpHttpError, json } from '../http.js'
import {
  parseJsonBody,
  readOptionalArrayField,
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'

const LANCE = 'agent:lance'
const DISCORD_MESSAGE = 'discord:message:'

function parseSource(body: Record<string, unknown>) {
  const source = requireRecord(body['source'], 'source')
  const threadRef = readOptionalTrimmedStringField(source, 'threadRef')
  return {
    gatewayId: requireTrimmedStringField(source, 'gatewayId'),
    conversationRef: requireTrimmedStringField(source, 'conversationRef'),
    ...(threadRef !== undefined ? { threadRef } : {}),
    messageRef: requireTrimmedStringField(source, 'messageRef'),
    authorRef: requireTrimmedStringField(source, 'authorRef'),
  }
}

function parseAttachment(input: unknown, index: number): InterfaceMessageAttachment {
  const field = `attachments[${index}]`
  const attachment = requireRecord(input, field)
  const { kind, sizeBytes } = attachment
  if (kind !== 'url' && kind !== 'file') {
    throw new AcpHttpError(400, 'bad_request', `${field}.kind must be "url" or "file"`, {
      field: `${field}.kind`,
    })
  }
  const location = kind === 'url' ? 'url' : 'path'
  const where = readOptionalTrimmedStringField(attachment, location)
  if (where === undefined) {
    throw new AcpHttpError(
      400,
      'bad_request',
      `${field}.${location} is required for ${kind} attachments`,
      { field: `${field}.${location}` }
    )
  }
  const filename = readOptionalTrimmedStringField(attachment, 'filename')
  const contentType = readOptionalTrimmedStringField(attachment, 'contentType')
  if (
    sizeBytes !== undefined &&
    (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
  ) {
    throw new AcpHttpError(
      400,
      'bad_request',
      `${field}.sizeBytes must be a non-negative safe integer`,
      { field: `${field}.sizeBytes` }
    )
  }
  return {
    kind,
    [location]: where,
    ...(filename !== undefined ? { filename } : {}),
    ...(contentType !== undefined ? { contentType } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  }
}

/**
 * The line a seat reads for one attachment. Discord's own URLs expire, so it names ACP's copy. That
 * path only exists on the ACP node; a seat elsewhere fetches the file from ACP (T-12176), into
 * $TMPDIR and never into its cwd, which is usually a repo checkout.
 */
function attachmentLine(
  deps: ResolvedAcpServerDeps,
  messageId: string,
  source: InterfaceMessageAttachment,
  resolved: ResolvedAttachment | undefined
): string {
  const type = source.contentType ?? resolved?.contentType ?? 'application/octet-stream'
  if (resolved === undefined) {
    return `Attachment unavailable: ${source.filename ?? 'attachment'} (${type}, discord message ${messageId})`
  }
  const line = `Attachment: ${resolved.path} (${type}, discord message ${messageId})`
  const url = spooledAttachmentUrl(deps.attachmentBaseUrl, deps.mediaStateDir, resolved.path)
  return url === undefined
    ? line
    : `${line}\n  from another node: curl -fsS '${url}' -o "\${TMPDIR:-/tmp}/${basename(resolved.path)}"`
}

function wrkqUnavailable(error?: unknown): AcpHttpError {
  return new AcpHttpError(503, 'wrkq_unavailable', 'wrkq did not take the message', {
    cause: error instanceof Error ? error.message : 'ACP has no wrkq connection',
  })
}

/** The envelope wrkq already has for this message, if the refusal is about a used key. */
function envelopeAlreadySent(error: unknown): string | undefined {
  if (!(error instanceof WorkRpcError) || error.domainCode !== 'WRKQ_CONFLICT') return undefined
  const existing = error.data?.['existingEnvelopeId']
  return typeof existing === 'string' ? existing : undefined
}

export const handleCreateInterfaceMessage: RouteHandler = async ({ request, deps }) => {
  const body = requireRecord(await parseJsonBody(request))
  const source = parseSource(body)
  const content = requireTrimmedStringField(body, 'content')
  const attachments = (readOptionalArrayField(body, 'attachments') ?? []).map(parseAttachment)

  const { messageRef, authorRef, ...place } = source
  const binding = deps.interfaceStore.bindings.resolve(place)
  if (binding === undefined) {
    throw new AcpHttpError(404, 'interface_binding_not_found', 'interface binding not found', place)
  }

  if (deps.workClientForPrincipal === undefined) throw wrkqUnavailable()
  let lance: WorkClient
  try {
    lance = await deps.workClientForPrincipal(LANCE)
    // Without a token this read answers at once: no file is saved while wrkq can't take the mail.
    if (attachments.length > 0) await lance.wrkq.commit.wait()
  } catch (error) {
    throw wrkqUnavailable(error)
  }

  const messageId = messageRef.replace(DISCORD_MESSAGE, '').replace(/[^A-Za-z0-9_-]/g, '_')
  const lines: string[] = []
  const downloaded: string[] = []
  for (const attachment of attachments) {
    const resolved = await resolveAttachment(attachment, {
      spoolId: messageId,
      stateDir: deps.mediaStateDir,
      maxBytes: deps.attachmentMaxBytes,
      fetchImpl: deps.attachmentFetchImpl,
    })
    lines.push(attachmentLine(deps, messageId, attachment, resolved))
    if (resolved?.downloaded === true) downloaded.push(resolved.path)
  }

  const seat = formatScopeHandle(parseScopeRef(binding.scopeRef))
  let sent: { roomUuid: string; roomKey: string; envelopeId: string | undefined }
  let repeated = false
  try {
    const said = await lance.wrkq.room.say({
      ref: seat,
      to: [seat],
      body: lines.length === 0 ? content : `${content}\n\n${lines.join('\n')}`,
      idempotencyKey: `interface:${source.gatewayId}:${messageRef}`,
      principalRef: LANCE,
    })
    sent = {
      roomUuid: said.room.uuid,
      roomKey: said.room.key,
      envelopeId: said.envelopes[0]?.id,
    }
  } catch (error) {
    const existing = envelopeAlreadySent(error)
    const refused =
      error instanceof WorkRpcError && error.domainCode !== undefined && error.retryable !== true
    // Without a clear refusal the envelope may exist and name these files, so they stay.
    if (refused) await Promise.all(downloaded.map((path) => rm(path, { force: true })))
    if (existing === undefined) throw refused ? error : wrkqUnavailable(error)
    const envelope = await lance.wrkq.envelope.show({ envelope: existing, principalRef: LANCE })
    sent = { roomUuid: envelope.roomUuid, roomKey: envelope.roomKey, envelopeId: envelope.id }
    repeated = true
  }

  deps.interfaceStore.messageSources.recordIfNew({
    ...source,
    bindingId: binding.bindingId,
    receivedAt: new Date().toISOString(),
  })

  return json({ currentState: { delivery: 'collaboration_ledger', ...sent } }, repeated ? 200 : 201)
}
