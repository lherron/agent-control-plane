/**
 * `acp c2 thread rebind` moves a thread's own seat to the same agent in another
 * project through the loopback-only `POST /v1/c2/threads/:id/rebind` route.
 *
 * `acp c2 scope show|set` — the C2 scope row on the Vesta seat (C2 rev 4 D5,
 * T-12207). It talks to the local HRC socket directly through acp-server's
 * scope helpers (hrc-sdk), writing as `agent:lance`; it never goes through an
 * ACP route. An absent row allows nothing.
 */
import {
  type C2ScopeClient,
  type C2ScopeRow,
  createC2ScopeClient,
  readC2Scope,
  resolveVestaSeat,
  validateScopeAllow,
  writeC2Scope,
} from 'acp-server'

import { CliUsageError } from '../cli-runtime.js'

import {
  parseArgs,
  readMultiStringFlag,
  readStringFlag,
  requireNoPositionals,
  requireStringFlag,
} from './options.js'
import { createRawRequesterFromParsed, renderJsonOrTable, resolveEnv } from './shared.js'

import type { CommandDependencies, CommandOutput } from './shared.js'

export type C2CommandDependencies = CommandDependencies & {
  c2ScopeClient?: C2ScopeClient | undefined
}

function renderScope(row: C2ScopeRow): string {
  const lines = [`vesta seat: ${row.vestaSeat}`]
  if (!row.present) {
    lines.push('scope: absent (allows nothing)')
    return lines.join('\n')
  }
  lines.push(`updated:    ${row.updatedAt ?? '-'} by ${row.updatedBy ?? '-'}`, 'allow:')
  for (const pattern of row.allow) lines.push(`  ${pattern}`)
  if (row.allow.length === 0) lines.push('  (empty: allows nothing)')
  return lines.join('\n')
}

export async function runC2Command(
  args: string[],
  deps: C2CommandDependencies = {}
): Promise<CommandOutput> {
  const [group, subcommand] = args
  if (group === 'thread' && subcommand === 'rebind') return runThreadRebind(args.slice(2), deps)
  if (group !== 'scope') throw new CliUsageError(`unknown c2 command: ${group ?? ''}`)
  const parsed = parseArgs(args.slice(2), {
    booleanFlags: ['--json', '--table'],
    stringFlags: ['--vesta-seat'],
    multiStringFlags: ['--allow'],
  })
  requireNoPositionals(parsed)
  const vestaSeat = resolveVestaSeat(
    readStringFlag(parsed, '--vesta-seat'),
    deps.env ?? process.env
  )
  const client = deps.c2ScopeClient ?? createC2ScopeClient()

  if (subcommand === 'show') {
    const row = await readC2Scope(client, vestaSeat)
    return renderJsonOrTable(parsed, row, () => renderScope(row))
  }
  if (subcommand === 'set') {
    const allow = readMultiStringFlag(parsed, '--allow')
    if (allow.length === 0) throw new CliUsageError('--allow <regex> is required (repeatable)')
    const invalid = validateScopeAllow(allow)
    if (invalid !== undefined) throw new CliUsageError(invalid)
    const row = await writeC2Scope(client, vestaSeat, allow)
    return renderJsonOrTable(parsed, row, () => renderScope(row))
  }
  throw new CliUsageError(`unknown c2 scope subcommand: ${subcommand ?? ''}`)
}

async function runThreadRebind(
  args: string[],
  deps: C2CommandDependencies
): Promise<CommandOutput> {
  const parsed = parseArgs(args, {
    booleanFlags: ['--json', '--table'],
    stringFlags: ['--server', '--actor', '--seat', '--if-match'],
  })
  const [threadId, ...extra] = parsed.positionals
  if (!threadId || extra.length > 0 || !/^W-\d+$/.test(threadId))
    throw new CliUsageError(
      'usage: acp c2 thread rebind <W-id> --seat <scopeRef> --if-match <etag>'
    )
  const expectEtag = Number(requireStringFlag(parsed, '--if-match'))
  if (!Number.isSafeInteger(expectEtag) || expectEtag < 1)
    throw new CliUsageError('--if-match must be the seat record etag (a positive integer)')
  // A seat names itself, so the kernel records the move as that seat's. Lance's shell has no seat.
  const scopeRef = resolveEnv(deps)['HRC_SESSION_REF']?.replace(/\/lane:.*$/, '')
  const response = await createRawRequesterFromParsed(parsed, deps).requestJson<
    Record<string, unknown>
  >({
    method: 'POST',
    path: `/v1/c2/threads/${threadId}/rebind`,
    ...(scopeRef ? { headers: { 'x-acp-caller-scope': scopeRef } } : {}),
    body: {
      requestId: `rebind-${threadId}-${Date.now()}`,
      seat: requireStringFlag(parsed, '--seat'),
      expectEtag,
    },
  })
  return renderJsonOrTable(parsed, response, () =>
    Object.entries(response)
      .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join('\n')
  )
}
