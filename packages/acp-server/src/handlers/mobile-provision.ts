import type { ProvisioningScalars } from 'agent-scope'
import { HrcDomainError, HrcErrorCode } from 'hrc-core'
import { readOptionalTrimmedStringField } from '../parsers/body.js'

const REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])
const PROVISION_HARNESSES = new Set(['claude-hrcpty', 'codex-hrcpty'])

export type MobileProvision = Pick<ProvisioningScalars, 'harness' | 'model' | 'reasoning_effort'>

/** The per-session selection in HRC's provision shape. */
export function parseMobileProvision(body: Record<string, unknown>): MobileProvision | undefined {
  const harness = readOptionalTrimmedStringField(body, 'harness')
  const model = readOptionalTrimmedStringField(body, 'model')
  const effort = readOptionalTrimmedStringField(body, 'reasoningEffort')
  if (harness !== undefined && !PROVISION_HARNESSES.has(harness)) {
    throw new HrcDomainError(
      HrcErrorCode.MALFORMED_REQUEST,
      'harness must be claude-hrcpty or codex-hrcpty',
      { field: 'harness' }
    )
  }
  if (harness !== undefined && model === undefined) {
    throw new HrcDomainError(HrcErrorCode.MALFORMED_REQUEST, 'harness requires a model', {
      field: 'model',
    })
  }
  if (effort !== undefined && !REASONING_EFFORTS.has(effort)) {
    throw new HrcDomainError(
      HrcErrorCode.MALFORMED_REQUEST,
      'reasoningEffort must be low, medium, high or xhigh',
      { field: 'reasoningEffort' }
    )
  }
  if (model === undefined && effort === undefined) return undefined
  return {
    ...(harness !== undefined ? { harness } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
  }
}

/** The requested provision keys HRC's summonDirectives do not carry as asked. */
export function unpreservedProvision(
  requested: MobileProvision,
  applied: MobileProvision | undefined
): Array<keyof MobileProvision> {
  return (Object.keys(requested) as Array<keyof MobileProvision>).filter(
    (key) => applied?.[key] !== requested[key]
  )
}
