/** Work on one id runs one at a time, across the short-lived services routes construct. */

const lifecycle = new WeakMap<object, Map<string, Promise<void>>>()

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
