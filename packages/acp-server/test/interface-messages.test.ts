import { describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  bindDiscordConversation,
  fakeWrkq,
  postDiscordMessage,
} from './fixtures/discord-interface-message.js'
import { withWiredServer } from './fixtures/wired-server.js'

const MESSAGE = {
  conversationRef: 'channel:123',
  messageRef: 'discord:message:123',
  authorRef: 'discord:user:999',
  content: 'Render this from the collaboration room.',
}

describe('POST /v1/interface/messages', () => {
  test('sends the message as room mail from Lance and records its source', async () => {
    const { principals, says, workClientForPrincipal } = fakeWrkq()
    await withWiredServer(
      async (fixture) => {
        bindDiscordConversation(fixture, {
          bindingId: 'ifb_123',
          conversationRef: 'channel:123',
        })

        const response = await postDiscordMessage(fixture, MESSAGE)

        expect(response.status).toBe(201)
        expect(await fixture.json<unknown>(response)).toEqual({
          currentState: {
            delivery: 'collaboration_ledger',
            roomUuid: 'room-uuid',
            roomKey: 'R-00001',
            envelopeId: 'EN-1',
          },
        })
        expect(principals).toEqual(['agent:lance'])
        const seat = `curly@${fixture.seed.projectId}`
        expect(says).toEqual([
          {
            ref: seat,
            to: [seat],
            body: MESSAGE.content,
            idempotencyKey: 'interface:discord_prod:discord:message:123',
            principalRef: 'agent:lance',
          },
        ])
        expect(
          fixture.interfaceStore.messageSources.getByMessageRef('discord_prod', MESSAGE.messageRef)
        ).toMatchObject({ bindingId: 'ifb_123', authorRef: MESSAGE.authorRef })
      },
      { workClientForPrincipal }
    )
  })

  test('answers a repeated message with the envelope it already has and keeps one copy of its files', async () => {
    const mediaStateDir = mkdtempSync(join(tmpdir(), 'acp-interface-repeat-'))
    const { says, workClientForPrincipal } = fakeWrkq()
    try {
      await withWiredServer(
        async (fixture) => {
          bindDiscordConversation(fixture, {
            bindingId: 'ifb_repeat',
            conversationRef: 'channel:123',
          })
          const message = {
            ...MESSAGE,
            attachments: [
              { kind: 'url' as const, url: 'https://cdn.test/a.txt', filename: 'a.txt' },
            ],
          }
          const first = await postDiscordMessage(fixture, message)
          const second = await postDiscordMessage(fixture, message)

          expect([first.status, second.status]).toEqual([201, 200])
          expect(await fixture.json<unknown>(second)).toEqual(await fixture.json<unknown>(first))
          expect(says).toHaveLength(1)
          expect(readdirSync(join(mediaStateDir, 'media', 'attachments', '123'))).toEqual(['a.txt'])
        },
        {
          mediaStateDir,
          attachmentFetchImpl: async () => new Response('a'),
          workClientForPrincipal,
        }
      )
    } finally {
      rmSync(mediaStateDir, { recursive: true, force: true })
    }
  })

  test('without wrkq the message is refused and nothing is saved', async () => {
    const mediaStateDir = mkdtempSync(join(tmpdir(), 'acp-interface-down-'))
    try {
      for (const workClientForPrincipal of [
        undefined,
        async () => {
          throw new Error('connection refused')
        },
      ]) {
        await withWiredServer(
          async (fixture) => {
            bindDiscordConversation(fixture, {
              bindingId: 'ifb_down',
              conversationRef: 'channel:123',
            })
            const response = await postDiscordMessage(fixture, {
              ...MESSAGE,
              attachments: [{ kind: 'url', url: 'https://cdn.test/a.txt' }],
            })
            expect(response.status).toBe(503)
            expect(
              fixture.interfaceStore.messageSources.getByMessageRef(
                'discord_prod',
                MESSAGE.messageRef
              )
            ).toBeUndefined()
            expect(existsSync(join(mediaStateDir, 'media'))).toBe(false)
          },
          {
            mediaStateDir,
            attachmentFetchImpl: async () => new Response('a'),
            ...(workClientForPrincipal !== undefined ? { workClientForPrincipal } : {}),
          }
        )
      }
    } finally {
      rmSync(mediaStateDir, { recursive: true, force: true })
    }
  })

  test('returns interface_binding_not_found when no active binding exists', async () => {
    await withWiredServer(async (fixture) => {
      const response = await postDiscordMessage(fixture, MESSAGE)
      const payload = await fixture.json<{ error: { code: string } }>(response)

      expect(response.status).toBe(404)
      expect(payload.error.code).toBe('interface_binding_not_found')
    })
  })

  test('names a local file as it is, and says which attachments it could not get', async () => {
    const mediaStateDir = mkdtempSync(join(tmpdir(), 'acp-interface-files-'))
    const existingPath = join(mediaStateDir, 'local image.png')
    writeFileSync(existingPath, 'local')
    const { says, workClientForPrincipal } = fakeWrkq()
    try {
      await withWiredServer(
        async (fixture) => {
          bindDiscordConversation(fixture, {
            bindingId: 'ifb_files',
            conversationRef: 'channel:123',
          })
          const response = await postDiscordMessage(fixture, {
            ...MESSAGE,
            content: 'files attached',
            attachments: [
              {
                kind: 'file',
                path: pathToFileURL(existingPath).href,
                filename: 'local image.png',
                contentType: 'image/png',
              },
              { kind: 'url', url: 'https://cdn.test/missing.png', filename: 'missing.png' },
              { kind: 'url', url: 'https://cdn.test/large.png', filename: 'large.png' },
            ],
          })

          expect(response.status).toBe(201)
          expect(says[0]?.body).toBe(
            `files attached\n\nAttachment: ${existingPath} (image/png, discord message 123)\nAttachment unavailable: missing.png (application/octet-stream, discord message 123)\nAttachment unavailable: large.png (application/octet-stream, discord message 123)`
          )
        },
        {
          mediaStateDir,
          attachmentMaxBytes: 8,
          attachmentFetchImpl: async (url) =>
            String(url).endsWith('large.png')
              ? new Response('too-large')
              : new Response('not found', { status: 404 }),
          workClientForPrincipal,
        }
      )
    } finally {
      rmSync(mediaStateDir, { recursive: true, force: true })
    }
  })

  test('spools Discord attachments before minting the ledger envelope body', async () => {
    const mediaStateDir = mkdtempSync(join(tmpdir(), 'acp-interface-ledger-media-'))
    const { says, workClientForPrincipal } = fakeWrkq()

    try {
      await withWiredServer(
        async (fixture) => {
          bindDiscordConversation(fixture, {
            bindingId: 'ifb_ledger_attachment',
            conversationRef: 'channel:ledger-attachment',
            now: '2026-08-31T14:48:00.000Z',
          })

          const sourceUrl =
            'https://cdn.discordapp.com/attachments/1165715502807658557/1543995780166066348/cody.png?ex=6a96e5a0&is=6a959420&hm=fixture&'
          const response = await postDiscordMessage(fixture, {
            conversationRef: 'channel:ledger-attachment',
            messageRef: 'discord:message:1543995780468047953',
            authorRef: 'discord:user:1165644636807778414',
            content: 'What is in this image?',
            attachments: [
              {
                kind: 'url',
                url: sourceUrl,
                filename: 'cody.png',
                contentType: 'image/png',
                sizeBytes: 1592152,
              },
            ],
          })

          expect(response.status).toBe(201)
          expect(says).toHaveLength(1)
          expect(says[0]?.body).not.toContain(sourceUrl)
          const localPath = says[0]?.body.match(/^Attachment: (.+) \(image\/png,/m)?.[1]
          expect(localPath).toContain(
            join(mediaStateDir, 'media', 'attachments', '1543995780468047953', 'cody.png')
          )
          expect(says[0]?.body).toBe(
            `What is in this image?\n\nAttachment: ${localPath} (image/png, discord message 1543995780468047953)`
          )
          expect(readFileSync(String(localPath), 'utf8')).toBe('fixture-image-bytes')
        },
        {
          mediaStateDir,
          attachmentFetchImpl: async () =>
            new Response('fixture-image-bytes', {
              headers: { 'content-type': 'image/png', 'content-length': '19' },
            }),
          workClientForPrincipal,
        }
      )
    } finally {
      rmSync(mediaStateDir, { recursive: true, force: true })
    }
  })

  test('announces a spooled Discord attachment at a URL a seat on another node can fetch (T-12176)', async () => {
    const mediaStateDir = mkdtempSync(join(tmpdir(), 'acp-interface-ledger-remote-'))
    const { says, workClientForPrincipal } = fakeWrkq()
    // Files a traversal would reach if the route trusted its params.
    mkdirSync(join(mediaStateDir, 'media', 'attachments', '9001'), { recursive: true })
    writeFileSync(join(mediaStateDir, 'media', 'secret.txt'), 'OUTSIDE-SPOOL')
    writeFileSync(join(mediaStateDir, 'media', 'attachments', '9001', '.hidden'), 'HIDDEN')

    try {
      await withWiredServer(
        async (fixture) => {
          bindDiscordConversation(fixture, {
            bindingId: 'ifb_ledger_remote',
            conversationRef: 'channel:ledger-remote',
            agent: 'smokey',
            now: '2026-10-31T12:00:00.000Z',
          })

          const response = await postDiscordMessage(fixture, {
            conversationRef: 'channel:ledger-remote',
            messageRef: 'discord:message:9001',
            authorRef: 'discord:user:lance',
            content: 'Quote the marker line.',
            attachments: [
              {
                kind: 'url',
                url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt?ex=1',
                filename: 'notes.txt',
                contentType: 'text/plain',
              },
            ],
          })
          expect(response.status).toBe(201)

          const localPath = join(mediaStateDir, 'media', 'attachments', '9001', 'notes.txt')
          const url = 'http://100.64.0.9:18470/v1/media/attachments/9001/notes.txt'
          expect(says[0]?.body).toBe(
            `Quote the marker line.\n\nAttachment: ${localPath} (text/plain, discord message 9001)\n  from another node: curl -fsS '${url}' -o "\${TMPDIR:-/tmp}/notes.txt"`
          )

          const fetched = await fixture.request({
            method: 'GET',
            path: '/v1/media/attachments/9001/notes.txt',
          })
          expect(fetched.status).toBe(200)
          expect(fetched.headers.get('content-type')).toBe('text/plain')
          expect(await fetched.text()).toBe('MARKER line one\n')

          const missing = await fixture.request({
            method: 'GET',
            path: '/v1/media/attachments/9001/absent.txt',
          })
          expect(missing.status).toBe(404)

          for (const path of [
            '/v1/media/attachments/9001/..%2Fsecret.txt',
            '/v1/media/attachments/9001/..%2F..%2Fsecret.txt',
            '/v1/media/attachments/..%2F..%2Fmedia/secret.txt',
            '/v1/media/attachments/%2E%2E/secret.txt',
            '/v1/media/attachments/../secret.txt',
            '/v1/media/attachments/9001/.hidden',
            '/v1/media/attachments/.9001/notes.txt',
          ]) {
            const refused = await fixture.handler(new Request(`http://acp.test${path}`))
            expect([400, 404]).toContain(refused.status)
            const text = await refused.text()
            expect(text).not.toContain('OUTSIDE-SPOOL')
            expect(text).not.toContain('HIDDEN')
          }
        },
        {
          mediaStateDir,
          attachmentBaseUrl: 'http://100.64.0.9:18470',
          attachmentFetchImpl: async () =>
            new Response('MARKER line one\n', { headers: { 'content-type': 'text/plain' } }),
          workClientForPrincipal,
        }
      )
    } finally {
      rmSync(mediaStateDir, { recursive: true, force: true })
    }
  })
})
