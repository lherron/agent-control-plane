/**
 * Lance's thread service. Reads come from their owners; the kernel's threads module carries
 * out everything that creates, opens, closes, moves or edits a thread.
 */
import type { KernelCaller } from '../kernel-client.js'
import { type RoutedMessage, deliverRouted } from './routed-delivery.js'
import { creationOptions, threadOptions } from './thread-composer.js'
import { type ThreadsDeps, threadContext } from './thread-context.js'
import { createMobileThread, createThread } from './thread-create.js'
import {
  activeThreadPage,
  completedThreads,
  listThreads,
  readThreadView,
  threadDetail,
  threadWorkspace,
} from './thread-reads.js'
import {
  closeThread,
  editThread,
  openNavigable,
  openThread,
  rebindThreadSeat,
  reopenThread,
} from './thread-requests.js'
import { editThought } from './thread-thought-edit.js'

/** How long a route may wait: the Mac gives up on a write after 90 seconds, the phone after 60. */
const WAIT_MS = { desktop: 85_000, mobile: 55_000 }

type Rest<F> = F extends (ctx: never, ...args: infer A) => unknown ? A : never

export function createThreads(deps: ThreadsDeps, client: keyof typeof WAIT_MS = 'desktop') {
  const ctx = threadContext(deps)
  const deadline = () => Date.now() + WAIT_MS[client]
  return {
    client: ctx.client,
    read: (id: string) => readThreadView(ctx, id),
    editThought: (...args: Rest<typeof editThought>) => editThought(ctx, ...args),
    workspace: (...args: Rest<typeof threadWorkspace>) => threadWorkspace(ctx, ...args),
    active: (...args: Rest<typeof activeThreadPage>) => activeThreadPage(ctx, ...args),
    list: (...args: Rest<typeof listThreads>) => listThreads(ctx, ...args),
    completed: (cursor: string | null, includeFixtures: boolean) =>
      completedThreads(ctx, cursor, includeFixtures),
    detail: (...args: Rest<typeof threadDetail>) => threadDetail(ctx, ...args),
    creationOptions: (project?: string) => creationOptions(ctx, project),
    options: (project?: string) => threadOptions(ctx, project),
    openNavigable: (id: string, requestId: string) =>
      openNavigable(id, requestId, 'navigable', deadline()),
    openVestaNavigable: (id: string, requestId: string) =>
      openNavigable(id, requestId, 'vesta', deadline()),
    createMobile: (input: Parameters<typeof createMobileThread>[1]) =>
      createMobileThread(ctx, input, deadline()),
    create: (input: Parameters<typeof createThread>[1]) => createThread(ctx, input, deadline()),
    deliver: (message: RoutedMessage, repeat: boolean) =>
      deliverRouted(message, repeat, deadline()),
    edit: (id: string, body: Parameters<typeof editThread>[1]) => editThread(id, body, deadline()),
    open: async (id: string, requestId: string) => {
      const { session: _, ...opened } = await openThread(id, requestId, deadline())
      return opened
    },
    reopen: (id: string, body: Parameters<typeof reopenThread>[1]) =>
      reopenThread(id, body, deadline()),
    close: (
      id: string,
      body: Parameters<typeof closeThread>[1],
      options: Parameters<typeof closeThread>[2] = {}
    ) => closeThread(id, body, options, deadline()),
    rebind: (id: string, body: Parameters<typeof rebindThreadSeat>[1], caller?: KernelCaller) =>
      rebindThreadSeat(id, body, deadline(), caller),
  }
}
