import { describe, expect, test } from 'bun:test'
import { hasHrcEvidenceOrigin } from '../src/hrc-evidence-origin.js'

describe('hasHrcEvidenceOrigin', () => {
  test('any present origin marks history; absent or null is live', () => {
    expect(hasHrcEvidenceOrigin({ evidenceOrigin: 'retained' })).toBe(true)
    expect(hasHrcEvidenceOrigin({ evidenceOrigin: 'imported' })).toBe(true)
    expect(hasHrcEvidenceOrigin({ evidenceOrigin: null })).toBe(false)
    expect(hasHrcEvidenceOrigin({})).toBe(false)
  })
})
