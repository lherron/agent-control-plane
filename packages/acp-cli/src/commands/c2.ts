/**
 * `acp c2 thread rebind` moves a thread's own seat to the same agent in another
 * project through the loopback-only `POST /v1/c2/threads/:id/rebind` route.
 *
 * `acp c2 scope show|set` calls the kernel's c2 module (`c2.scope`) as Lance. It never
 * goes through an ACP route. An absent row allows nothing.
 */
import { type CardScope, callCardScope } from 'acp-server'

import { CliUsageError } from '../cli-runtime.js'

import {
  parseArgs,
  readMultiStringFlag,
  requireNoPositionals,
  requireStringFlag,
} from './options.js'
import { createRawRequesterFromParsed, renderJsonOrTable, resolveEnv } from './shared.js'

import type { CommandDependencies, CommandOutput } from './shared.js'

function renderScope(row: CardScope): string {
  const lines = [`vesta seat: ${row.vestaSeat}`]
  if (!row.present) {
    lines.push('scope: absent (allows nothing)')
    return lines.join('\n')
  }
  if (row.updatedAt) lines.push(`updated:    ${row.updatedAt}`)
  lines.push('allow:')
  for (const pattern of row.allow) lines.push(`  ${pattern}`)
  if (row.allow.length === 0) lines.push('  (empty: allows nothing)')
  return lines.join('\n')
}

export async function runC2Command(
  args: string[],
  deps: CommandDependencies = {}
): Promise<CommandOutput> {
  const [group, subcommand] = args
  if (group === 'thread' && subcommand === 'rebind') return runThreadRebind(args.slice(2), deps)
  if (group !== 'scope') throw new CliUsageError(`unknown c2 command: ${group ?? ''}`)
  const parsed = parseArgs(args.slice(2), {
    booleanFlags: ['--json', '--table'],
    multiStringFlags: ['--allow'],
  })
  requireNoPositionals(parsed)

  if (subcommand === 'show') {
    const row = await callCardScope()
    return renderJsonOrTable(parsed, row, () => renderScope(row))
  }
  if (subcommand === 'set') {
    const allow = readMultiStringFlag(parsed, '--allow')
    if (allow.length === 0) throw new CliUsageError('--allow <regex> is required (repeatable)')
    const row = await callCardScope(allow)
    return renderJsonOrTable(parsed, row, () => renderScope(row))
  }
  throw new CliUsageError(`unknown c2 scope subcommand: ${subcommand ?? ''}`)
}

async function runThreadRebind(args: string[], deps: CommandDependencies): Promise<CommandOutput> {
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
