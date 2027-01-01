/**
 * Mobile-surface bearer auth state.
 *
 * Two pieces of state live here and nowhere else:
 *
 *  - the durable device roster + `enforce` flag, persisted as flat JSON under the
 *    acp state dir (`mobile-auth.json`). **The server is the file's only writer** —
 *    the CLI mutates it exclusively through the loopback admin routes, so there is
 *    never a second process racing on the same file.
 *  - the at-most-one outstanding pairing code, held in memory only. A code is a
 *    5-minute single-use credential; surviving a daemon restart buys nothing and
 *    would put a live credential on disk.
 *
 * Every credential comparison here is constant-time over SHA-256 digests: token
 * verification walks the whole roster without short-circuiting, so a caller cannot
 * learn how far down the list a near-match sat.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { acpStateDir } from '../state-dir.js'

export const DEFAULT_MOBILE_AUTH_PATH = join(acpStateDir(), 'mobile-auth.json')

/** Single-use pairing code lifetime. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000
export const PAIRING_CODE_LENGTH = 8

/**
 * Unambiguous code alphabet: no 0/O, no 1/I/L, no U (reads as V when spoken).
 * Codes are read off a terminal and typed into a phone, so shape-collisions cost
 * a re-mint every time.
 */
const PAIRING_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ'

export type MobileAuthDevice = {
  /**
   * Short random operator handle for `acp mobile devices list|revoke`
   * (deviceName is not unique). NOT a credential: it is never accepted as auth,
   * and knowing it grants nothing.
   */
  deviceId: string
  /** Hex SHA-256 of the bearer token. The token itself is never stored. */
  tokenHash: string
  deviceName?: string | undefined
  scope?: string
  tag?: string
  pairedAt: string
  /** The operator allowed this device to use agent sessions. Only the boolean `true` counts. */
  sessions?: boolean
}

export type MobileAuthState = {
  enforce: boolean
  devices: MobileAuthDevice[]
}

export type MobileAuthPublicDevice = {
  deviceId: string
  deviceName?: string | undefined
  scope?: string
  tag?: string
  pairedAt: string
  sessions?: true
}

export type MintedPairingCode = {
  code: string
  expiresAt: string
}

export type RedeemedPairing = {
  /** Returned to the client exactly once; only its hash is retained. */
  token: string
  device: MobileAuthDevice
}

export class MobileAuthEmptyRosterError extends Error {
  constructor() {
    super(
      'refusing to enable mobile bearer enforcement with no paired devices: the surface would be unreachable from every non-loopback client until a device pairs. Re-run with --force if that is intended.'
    )
    this.name = 'MobileAuthEmptyRosterError'
  }
}

export interface MobileAuthStore {
  /** Roster + flag, safe to render (no hashes). */
  readPublicState(): { enforce: boolean; devices: MobileAuthPublicDevice[] }
  isEnforcing(): boolean
  /** Check every stored hash and return the matched device. */
  verifyToken(token: string): MobileAuthDevice | undefined
  mintPairingCode(scope?: string, tag?: string): MintedPairingCode
  /** Consumes the outstanding code on first success only. */
  redeemPairingCode(
    code: string,
    deviceName?: string,
    expectedScope?: string
  ): RedeemedPairing | undefined
  revokeDevice(deviceId: string): MobileAuthPublicDevice | undefined
  /** Allow or deny one device the agent-session routes. The caller checks that its scope may have them. */
  setDeviceSessions(deviceId: string, allow: boolean): MobileAuthPublicDevice | undefined
  /** Throws `MobileAuthEmptyRosterError` when enabling against an empty roster without `force`. */
  setEnforce(enforce: boolean, options?: { force?: boolean | undefined }): { enforce: boolean }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Constant-time equality for two hex digests. Length mismatch is rejected before
 * `timingSafeEqual` (which throws on unequal buffers) — digests here are always
 * the same width, so a mismatch means malformed state, not a near-miss.
 */
function hexDigestEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false
  }
  const left = Buffer.from(a, 'hex')
  const right = Buffer.from(b, 'hex')
  if (left.length !== right.length || left.length === 0) {
    return false
  }
  return timingSafeEqual(left, right)
}

function randomFromAlphabet(length: number, alphabet: string): string {
  // Rejection-free: 256 % alphabet.length would bias, so draw a fresh byte for
  // any value in the biased tail.
  const limit = Math.floor(256 / alphabet.length) * alphabet.length
  let out = ''
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) {
        continue
      }
      out += alphabet[byte % alphabet.length]
      if (out.length === length) {
        break
      }
    }
  }
  return out
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]/g, '')
}

export function isMobilePairingTag(tag: unknown): tag is string {
  return typeof tag === 'string' && Array.from(tag).length <= 128 && !/[\uD800-\uDFFF]/u.test(tag)
}

function isMobileAuthDevice(value: unknown): value is MobileAuthDevice {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    typeof record['deviceId'] === 'string' &&
    typeof record['tokenHash'] === 'string' &&
    typeof record['pairedAt'] === 'string' &&
    (record['deviceName'] === undefined || typeof record['deviceName'] === 'string') &&
    (record['scope'] === undefined || typeof record['scope'] === 'string') &&
    (record['tag'] === undefined || isMobilePairingTag(record['tag']))
  )
}

function parseState(raw: string): MobileAuthState {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null) {
    return { enforce: false, devices: [] }
  }
  const record = parsed as Record<string, unknown>
  const devices = Array.isArray(record['devices'])
    ? record['devices'].filter(isMobileAuthDevice)
    : []
  return { enforce: record['enforce'] === true, devices }
}

type Clock = () => number

export type MobileAuthStoreOptions = {
  /** Omit for a memory-only store (tests); the daemon always passes a path. */
  path?: string | undefined
  now?: Clock | undefined
}

export function createMobileAuthStore(options: MobileAuthStoreOptions = {}): MobileAuthStore {
  const path = options.path
  const now = options.now ?? (() => Date.now())

  const initialState: MobileAuthState = { enforce: false, devices: [] }
  let state: MobileAuthState = load()
  let outstandingCode:
    | { codeHash: string; expiresAtMs: number; scope: string | undefined; tag: string | undefined }
    | undefined

  function load(): MobileAuthState {
    if (path === undefined) {
      return initialState
    }
    try {
      return parseState(readFileSync(path, 'utf8'))
    } catch {
      // Absent or unreadable file is the cold-start posture: not enforcing, no devices.
      return initialState
    }
  }

  function persist(): void {
    if (path === undefined) {
      return
    }
    mkdirSync(dirname(path), { recursive: true })
    // Write-then-rename: a torn read of this file would silently disarm the gate
    // or drop the roster.
    const temp = `${path}.tmp-${process.pid}`
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    renameSync(temp, path)
  }

  function publicDevice(device: MobileAuthDevice): MobileAuthPublicDevice {
    return {
      deviceId: device.deviceId,
      ...(device.deviceName !== undefined ? { deviceName: device.deviceName } : {}),
      ...(device.scope !== undefined ? { scope: device.scope } : {}),
      ...(device.tag !== undefined ? { tag: device.tag } : {}),
      pairedAt: device.pairedAt,
      ...(device.sessions === true ? { sessions: true } : {}),
    }
  }

  return {
    readPublicState() {
      return { enforce: state.enforce, devices: state.devices.map(publicDevice) }
    },

    isEnforcing() {
      return state.enforce
    },

    verifyToken(token) {
      const candidate = token.trim()
      if (candidate.length === 0) {
        return undefined
      }
      const hash = sha256Hex(candidate)
      // Deliberately non-short-circuiting: every device costs the same compare.
      let matched: MobileAuthDevice | undefined
      for (const device of state.devices) {
        if (hexDigestEquals(hash, device.tokenHash)) {
          matched = device
        }
      }
      return matched
    },

    mintPairingCode(scope, tag) {
      const code = randomFromAlphabet(PAIRING_CODE_LENGTH, PAIRING_CODE_ALPHABET)
      const expiresAtMs = now() + PAIRING_CODE_TTL_MS
      // At most one outstanding code: minting voids whatever was outstanding.
      outstandingCode = { codeHash: sha256Hex(code), expiresAtMs, scope, tag }
      return { code, expiresAt: new Date(expiresAtMs).toISOString() }
    },

    redeemPairingCode(code, deviceName, expectedScope) {
      const presented = normalizeCode(code)
      if (presented.length === 0) {
        return undefined
      }
      const presentedHash = sha256Hex(presented)
      const outstanding = outstandingCode
      // Compare even when nothing is outstanding, so "no code minted" and "wrong
      // code" cost the same.
      const matches = hexDigestEquals(
        presentedHash,
        outstanding?.codeHash ??
          sha256Hex(randomFromAlphabet(PAIRING_CODE_LENGTH, PAIRING_CODE_ALPHABET))
      )
      if (outstanding === undefined || !matches) {
        return undefined
      }
      if (now() > outstanding.expiresAtMs) {
        outstandingCode = undefined
        return undefined
      }
      if (expectedScope !== undefined && outstanding.scope !== expectedScope) {
        return undefined
      }

      // Single use: consumed on first success only (a failed redeem above leaves
      // the code live so a typo does not force a re-mint).
      outstandingCode = undefined
      const token = randomBytes(32).toString('base64url')
      const device: MobileAuthDevice = {
        deviceId: randomBytes(6).toString('hex'),
        tokenHash: sha256Hex(token),
        ...(deviceName !== undefined && deviceName.length > 0 ? { deviceName } : {}),
        ...(outstanding.scope !== undefined ? { scope: outstanding.scope } : {}),
        ...(outstanding.tag !== undefined ? { tag: outstanding.tag } : {}),
        pairedAt: new Date(now()).toISOString(),
      }
      state = { ...state, devices: [...state.devices, device] }
      persist()
      return { token, device }
    },

    revokeDevice(deviceId) {
      const found = state.devices.find((device) => device.deviceId === deviceId)
      if (found === undefined) {
        return undefined
      }
      state = { ...state, devices: state.devices.filter((device) => device !== found) }
      persist()
      return publicDevice(found)
    },

    setDeviceSessions(deviceId, allow) {
      const found = state.devices.find((device) => device.deviceId === deviceId)
      if (found === undefined) {
        return undefined
      }
      const { sessions: _, ...rest } = found
      const updated: MobileAuthDevice = allow ? { ...rest, sessions: true } : rest
      state = {
        ...state,
        devices: state.devices.map((device) => (device === found ? updated : device)),
      }
      persist()
      return publicDevice(updated)
    },

    setEnforce(enforce, setOptions = {}) {
      if (enforce && state.devices.length === 0 && setOptions.force !== true) {
        throw new MobileAuthEmptyRosterError()
      }
      state = { ...state, enforce }
      persist()
      return { enforce }
    },
  }
}

const storesByPath = new Map<string, MobileAuthStore>()

/**
 * Process-wide store for a given file path.
 *
 * `cli.ts` resolves server deps twice (once for the HTTP router, once for the WS
 * upgrade path); two independent stores over one flat file would mean two writers
 * and a gate that disagrees with itself between HTTP and WS. Caching by path makes
 * that impossible rather than merely unlikely.
 */
export function resolveMobileAuthStore(env: NodeJS.ProcessEnv = process.env): MobileAuthStore {
  const configured = env['ACP_MOBILE_AUTH_PATH']?.trim()
  if (configured === undefined || configured.length === 0) {
    if (env['NODE_ENV'] === 'test') {
      // Never touch the operator's live auth state from a test runner: an
      // unscoped default here could disarm (or arm) the real gate. Tests that
      // exercise persistence pass an explicit path.
      return createMobileAuthStore()
    }
    return resolveMobileAuthStore({ ...env, ACP_MOBILE_AUTH_PATH: DEFAULT_MOBILE_AUTH_PATH })
  }

  const existing = storesByPath.get(configured)
  if (existing !== undefined) {
    return existing
  }
  const store = createMobileAuthStore({ path: configured })
  storesByPath.set(configured, store)
  return store
}
