import { expect, test } from 'bun:test'

import { encodeWorkspaceCursor } from '../../src/c2/thread-workspace-cursor.js'
import { withC2Acp } from './c2-acp.js'

test('member cards distinguish malformed cursors from a valid cursor whose revision is gone', async () => {
  await withC2Acp(async (acp) => {
    const path = '/v1/c2/cards/members?v=2'
    const first = await acp.getJson(path)
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ wire: 2, entries: [], feed: [], nextCursor: null })

    const cursor = (offset: number) =>
      encodeWorkspaceCursor('member-cards', 'loopback', { revision: 'gone', offset })
    for (const invalid of ['!', cursor(1)]) {
      expect(await acp.getJson(`${path}&cursor=${invalid}`)).toEqual({
        status: 400,
        body: { ok: false, code: 'invalid_cursor' },
      })
    }
    expect(await acp.getJson(`${path}&cursor=${cursor(50)}`)).toEqual({
      status: 409,
      body: { ok: false, code: 'revision_expired' },
    })
  })
})
