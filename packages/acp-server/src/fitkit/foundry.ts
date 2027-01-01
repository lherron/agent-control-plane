import type { Fleet, FleetQuery } from './fleet.js'

export type WriteStatus = { status: string; code?: string }
/** One call. It resolves with the whole success reply as text, or rejects with a FoundryRefusal. */
export type FoundryCall = (operation: string, args: object, timeoutMs: number) => Promise<string>
export type NamedFinding = { project: string; check: string; subject: string }

/** Why Foundry gave no answer: its refusal's code, or one of ACP's own. */
export class FoundryRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'FoundryRefusal'
  }
}

export const UNREACHED = 'Foundry did not answer'

// These say the question was wrong. Any other failure means Foundry can't answer
// now, which an earlier answer can cover.
const WRONG_QUESTION = new Set([
  'fitkit_check_unknown',
  'fitkit_project_unknown',
  'fitkit_fleet_date_invalid',
  'fitkit_standard_unknown',
  'fitkit_standard_revision_unknown',
])
const REUSE_MS = 2_000
const READ_TIMEOUT_MS = 10_000
// Foundry waits up to 4 s for a project that is measuring, then refuses the write.
const WRITE_TIMEOUT_MS = 15_000
const KEPT_ANSWERS = 50

/** Runs `foundry direct`, against another fleet than the live one when given its state root. */
export function foundryDirect(stateRoot?: string): FoundryCall {
  return async (operation, args, timeout) => {
    let output: string
    let errors: string
    let killed: boolean
    try {
      const child = Bun.spawn(['foundry', 'direct', operation, JSON.stringify(args)], {
        // Outside every root, so any live host can answer.
        cwd: '/',
        env: {
          ...process.env,
          PRAESIDIUM_CALLER: 'acp:fitkit',
          ...(stateRoot === undefined ? {} : { FOUNDRY_STATE_ROOT: stateRoot }),
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout,
        killSignal: 'SIGKILL',
      })
      ;[output, errors] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      killed = child.signalCode !== null
    } catch {
      throw new FoundryRefusal('owner_unavailable')
    }
    if (killed) throw new FoundryRefusal('owner_timeout')
    let reply: { kind?: string; error?: { class?: string; code?: string } }
    try {
      reply = JSON.parse(output || errors)
    } catch {
      throw new FoundryRefusal('invalid_owner_reply')
    }
    if (reply.kind === 'success') return output
    throw new FoundryRefusal(
      (reply.error?.class === 'refusal' && reply.error.code) || 'owner_unavailable'
    )
  }
}

/** ACP's questions to Foundry's kernel, and its last good answers. */
export class Foundry {
  private readonly recent = new Map<string, { at: number; answer: Promise<string> }>()
  // Kept as text: an answer is up to 1 MB and is only needed when Foundry is away.
  private readonly kept = new Map<string, { at: number; text: string }>()

  constructor(private readonly call: FoundryCall) {}

  /** `at` is when it was asked. `stale` marks the last good answer, given because Foundry can't be reached. */
  async read<T>(
    operation: string,
    args: object
  ): Promise<{ result: T; at: number; stale: boolean }> {
    const key = JSON.stringify([operation, args])
    try {
      const { at, text } = await this.shared(key, operation, args)
      return { result: JSON.parse(text).result, at, stale: false }
    } catch (error) {
      const kept = this.kept.get(key)
      if (kept === undefined || WRONG_QUESTION.has(refusalCode(error))) throw error
      return { result: JSON.parse(kept.text).result, at: kept.at, stale: true }
    }
  }

  async fleet(query: FleetQuery): Promise<{ fleet: Fleet; stale: boolean }> {
    const { result: fleet, stale } = await this.read<Fleet>('fitkit.fleet', query)
    if (stale) {
      for (const project of fleet.projects) project.stale = true
      if (fleet.history) {
        fleet.history.complete = false
        fleet.history.reason = UNREACHED
        fleet.history.attempts.complete = false
        if (fleet.history.day) fleet.history.day.complete = false
      }
    }
    return { fleet, stale }
  }

  /** One status per finding, in the order given. */
  async write(
    operation: 'fitkit.request' | 'fitkit.waive',
    args: { findings: NamedFinding[]; by: string; [field: string]: unknown }
  ): Promise<WriteStatus[]> {
    try {
      const { results } = JSON.parse(await this.call(operation, args, WRITE_TIMEOUT_MS)).result
      return results
    } finally {
      // A read that started before the write ended may not show it.
      this.recent.clear()
    }
  }

  private async shared(key: string, operation: string, args: object) {
    const now = Date.now()
    for (const [other, { at }] of this.recent) {
      if (now - at >= REUSE_MS) this.recent.delete(other)
    }
    let asked = this.recent.get(key)
    if (asked === undefined) {
      asked = { at: now, answer: this.call(operation, args, READ_TIMEOUT_MS) }
      this.recent.set(key, asked)
    }
    try {
      const answer = { at: asked.at, text: await asked.answer }
      this.keep(key, answer)
      return answer
    } catch (error) {
      if (this.recent.get(key) === asked) this.recent.delete(key)
      throw error
    }
  }

  private keep(key: string, answer: { at: number; text: string }) {
    if ((this.kept.get(key)?.at ?? 0) > answer.at) return
    this.kept.delete(key)
    this.kept.set(key, answer)
    const oldest = this.kept.keys().next().value
    if (this.kept.size > KEPT_ANSWERS && oldest !== undefined) this.kept.delete(oldest)
  }
}

export function refusalCode(error: unknown): string {
  return error instanceof FoundryRefusal ? error.code : 'owner_unavailable'
}
