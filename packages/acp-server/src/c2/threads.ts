/**
 * Lance's thread service, with wrkq replay/fences and explicit HRC partial outcomes.
 * Each operation family lives in its own module; this binds them to one context.
 */
import { closeThread } from './thread-close.js'
import { creationOptions, threadOptions } from './thread-composer.js'
import { type ThreadsDeps, threadContext } from './thread-context.js'
import { createMobileThread, createThread } from './thread-create.js'
import { editThread } from './thread-edit.js'
import {
  openMobileThread,
  openThread,
  openVestaThread,
  steerProposal,
  wakeVestaForThought,
  wakeVestaForThoughtEdit,
} from './thread-open.js'
import {
  activeThreadPage,
  completedThreads,
  listThreads,
  readThreadView,
  threadDetail,
  threadWorkspace,
} from './thread-reads.js'
import { rebindThreadSeat } from './thread-rebind.js'
import { reopenThread } from './thread-reopen.js'
import { editThought } from './thread-thought-edit.js'

type Rest<F> = F extends (ctx: never, ...args: infer A) => unknown ? A : never

export function createThreads(deps: ThreadsDeps) {
  const ctx = threadContext(deps)
  return {
    client: ctx.client,
    read: (id: string) => readThreadView(ctx, id),
    steerProposal: (...args: Rest<typeof steerProposal>) => steerProposal(ctx, ...args),
    wakeVestaForThought: (...args: Rest<typeof wakeVestaForThought>) =>
      wakeVestaForThought(ctx, ...args),
    wakeVestaForThoughtEdit: (...args: Rest<typeof wakeVestaForThoughtEdit>) =>
      wakeVestaForThoughtEdit(ctx, ...args),
    editThought: (...args: Rest<typeof editThought>) => editThought(ctx, ...args),
    workspace: (...args: Rest<typeof threadWorkspace>) => threadWorkspace(ctx, ...args),
    active: (...args: Rest<typeof activeThreadPage>) => activeThreadPage(ctx, ...args),
    list: (...args: Rest<typeof listThreads>) => listThreads(ctx, ...args),
    completed: (cursor: string | null, includeFixtures: boolean) =>
      completedThreads(ctx, cursor, includeFixtures),
    detail: (...args: Rest<typeof threadDetail>) => threadDetail(ctx, ...args),
    creationOptions: (project?: string) => creationOptions(ctx, project),
    options: (project?: string) => threadOptions(ctx, project),
    openNavigable: (id: string, requestId: string) => openMobileThread(ctx, id, requestId),
    openVestaNavigable: (id: string, requestId: string) => openVestaThread(ctx, id, requestId),
    createMobile: (...args: Rest<typeof createMobileThread>) => createMobileThread(ctx, ...args),
    create: (...args: Rest<typeof createThread>) => createThread(ctx, ...args),
    edit: (...args: Rest<typeof editThread>) => editThread(ctx, ...args),
    open: (selector: string, requestId: string) => openThread(ctx, selector, requestId),
    reopen: (...args: Rest<typeof reopenThread>) => reopenThread(ctx, ...args),
    close: (...args: Rest<typeof closeThread>) => closeThread(ctx, ...args),
    rebind: (...args: Rest<typeof rebindThreadSeat>) => rebindThreadSeat(ctx, ...args),
  }
}
