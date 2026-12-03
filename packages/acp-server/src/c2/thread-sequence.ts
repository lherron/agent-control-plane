/** Per-thread admission shared by route services, the card host and the sweep. */

// Routes construct short-lived services; share admission across those services and the card host.
const pendingOpens = new WeakMap<object, Map<string, Promise<unknown>>>()
const lifecycle = new WeakMap<object, Map<string, Promise<void>>>()

/** Route services and the scheduled sweep share a sequence on the C2 HRC home. */
export async function sequenceThread<T>(
  home: object,
  id: string,
  operation: () => Promise<T>
): Promise<T> {
  let pending = lifecycle.get(home)
  if (!pending) {
    pending = new Map()
    lifecycle.set(home, pending)
  }
  const result = (pending.get(id) ?? Promise.resolve()).then(operation)
  const tail = result.then(
    () => {},
    () => {}
  )
  pending.set(id, tail)
  try {
    return await result
  } finally {
    if (pending.get(id) === tail) pending.delete(id)
  }
}

/** Concurrent opens of one key share the first open's result. */
export function coalesceOpen<T>(host: object, id: string, operation: () => Promise<T>): Promise<T> {
  let pending = pendingOpens.get(host)
  if (!pending) {
    pending = new Map()
    pendingOpens.set(host, pending)
  }
  const existing = pending.get(id)
  if (existing) return existing as Promise<T>
  const result = operation().finally(() => pending.delete(id))
  pending.set(id, result)
  return result
}
