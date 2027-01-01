#!/usr/bin/env bun
import { Database } from 'bun:sqlite'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { repoRoot } from './lib/live-discovery.ts'

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

async function main(): Promise<void> {
  const rawRoot = process.env['ACP_DEV_ENV_ROOT']
  assert(
    rawRoot && /^\/tmp\/acpv-[a-zA-Z0-9-]+$/.test(rawRoot),
    'require fresh /tmp/acpv-<id> owned dev-env root'
  )
  const root = await realpath(rawRoot)
  const base = process.env['ACP_BASE_URL']
  assert(base, 'ACP_BASE_URL required')
  const url = new URL(base)
  const port = (await readFile(join(root, 'acp.port'), 'utf8')).trim()
  assert(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port === port &&
      port !== '18470',
    'require allocated scratch loopback port, never production'
  )
  for (const [key, relative] of [
    ['WRKQ_DB', 'db/wrkq.db'],
    ['HRC_RUNTIME_DIR', 'hrc-run'],
    ['HRC_STATE_DIR', 'hrc-state'],
    ['ASP_AGENTS_ROOT', 'agents'],
    ['ACP_RUNTIME_DIR', 'acp-run'],
    ['ACP_STATE_DB_PATH', 'db/acp-state.db'],
    ['ACP_INTERFACE_DB_PATH', 'db/acp-interface.db'],
  ]) {
    const value = process.env[key as string]
    assert(value && (await realpath(value)) === join(root, relative as string), `unsafe ${key}`)
  }
  assert(await Bun.file(join(root, 'processes')).exists(), 'missing owned process registry')
  const evidence: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    sourceSha: Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repoRoot })
      .stdout.toString()
      .trim(),
    installedAcpSha: null,
    implementation: 'source CLI and source ACP; installed HRC/wrkq substrate',
    root,
    base,
    proven: [],
    undriven: [
      'effects',
      'Discord',
      'mobile bearer/history/WS',
      'viewers',
      'deployment',
      'catalog/promotion',
    ],
  }
  const records: unknown[] = []
  evidence['proven'] = records
  async function http(path: string, expected: number): Promise<Record<string, unknown>> {
    const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(10000) })
    const body = (await response.json()) as Record<string, unknown>
    records.push({ kind: 'http', path, status: response.status, keys: Object.keys(body).sort() })
    assert(response.status === expected, `${path}: expected ${expected}, got ${response.status}`)
    return body
  }
  // Observe real wire keys before asserting the declared binding response shape.
  await http('/v1/mobile/health', 200)
  const observed = await http('/v1/interface/bindings', 200)
  assert(Array.isArray(observed['bindings']), 'observed binding list lacks bindings array')
  const gateway = `verify-scratch-${process.pid}`
  async function cli(args: string[]): Promise<Record<string, unknown>> {
    const child = Bun.spawn(
      [
        'bun',
        join(repoRoot, 'packages/acp-cli/src/cli.ts'),
        ...args,
        '--server',
        base as string,
        '--json',
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    )
    const stdout = await new Response(child.stdout).text()
    const stderr = await new Response(child.stderr).text()
    assert((await child.exited) === 0, `CLI failed: ${stderr}`)
    return JSON.parse(stdout) as Record<string, unknown>
  }
  const conversation = ['--gateway', gateway, '--conversation-ref', 'channel:verify-scratch']
  const created = await cli([
    'admin',
    'interface',
    'binding',
    'set',
    ...conversation,
    '--scope-ref',
    'agent:verify-scratch:project:verify-scratch',
    '--actor',
    'verify-scratch',
  ])
  const binding = created['binding'] as Record<string, unknown>
  assert(binding?.['gatewayId'] === gateway, 'binding-set: gateway mismatch')
  records.push({ kind: 'binding-set', keys: Object.keys(binding).sort() })
  const listed = await cli(['admin', 'interface', 'binding', 'list', '--gateway', gateway])
  const rows = listed['bindings'] as Record<string, unknown>[]
  assert(
    rows?.length === 1 && rows[0]?.['bindingId'] === binding['bindingId'],
    'binding-list: created binding missing'
  )
  records.push({ kind: 'binding-list', bindingId: binding['bindingId'] })
  await http('/v1/admin/projects', 404)
  await http('/v1/verify-scratch-missing', 404)
  const database = new Database(join(root, 'db/acp-interface.db'), { readonly: true })
  try {
    const row = database.query('SELECT * FROM interface_bindings WHERE gateway_id = ?').get(gateway)
    assert(row, 'binding missing from persisted SQLite')
    records.push({ kind: 'interface-sqlite-persistence', gateway })
  } finally {
    database.close()
  }
  await writeFile(join(root, 'verify-evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(
    `PASS scratch HTTP/CLI/interface persistence: ${records.length} observations; report ${root}/verify-evidence.json`
  )
}

if (import.meta.main) await main()
