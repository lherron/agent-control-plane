/**
 * Per-instance configuration of the C2 mobile cards host (T-12207).
 *
 * This is ordinary instance config, not a feature flag: the `/v1/mobile/c2/*`
 * routes always exist, behind the existing mobile gate. The scope allowlist is
 * NOT here: the kernel's c2 module owns it (`c2.scope`).
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

export type AcpC2Config = {
  /**
   * Artifact roots, resolved with realpath before containment checks. Default:
   * `~/praesidium/var/wrkq-artifacts` and `~/praesidium/var/scratch/c2`.
   */
  artifactRoots?: readonly string[] | undefined
  /** How often the card view is read when nothing said it changed. */
  pollMs?: number | undefined
}

/** What the old controller read beside that. Deleted with controller-host.ts (T-18442). */
export type C2ControllerConfig = AcpC2Config & {
  vestaSeat: string
  node?: string | undefined
  literalInputTimeoutMs?: number | undefined
  settleMs?: number | undefined
  reviewAfterMs?: number | undefined
  graceMs?: number | undefined
}

export const C2_DEFAULTS = {
  pollMs: 30_000,
  literalInputTimeoutMs: 30_000,
} as const

export function defaultArtifactRoots(): string[] {
  const root = join(homedir(), 'praesidium', 'var')
  return [join(root, 'wrkq-artifacts'), join(root, 'scratch', 'c2')]
}
