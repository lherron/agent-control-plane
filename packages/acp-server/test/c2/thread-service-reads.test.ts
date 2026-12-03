/** Characterization: the thread service's read projections (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'

import { CLOCK, golden, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

test('read, list, completed, detail, workspace and composer options', async () => {
  const w = seededWorld()
  const s = w.service()
  const results = [
    await w.run('read own', () => s.read('W-00001')),
    await w.run('read missing', () => s.read('W-99999')),
    await w.run('read task', () => s.read('T-00010')),
    await w.run('list', () => s.list()),
    await w.run('list fixtures', () => s.list(true)),
    await w.run('completed first page', () => s.completed(null, false)),
    await w.run('detail', () => s.detail('W-00001')),
    await w.run('workspace own', () => s.workspace('W-00001')),
    await w.run('workspace bookmark', () => s.workspace('W-00002')),
    await w.run('workspace packet', () => s.workspace('W-00009', true)),
    await w.run('options', () => s.options()),
    await w.run('options acp', () => s.options('acp')),
    await w.run('creation options', () => s.creationOptions('acp')),
  ]
  const { expected, actual } = golden(join(import.meta.dir, 'golden/thread-service-reads.json'), {
    results,
    state: w.state(),
  })
  expect(actual).toEqual(expected)
})
