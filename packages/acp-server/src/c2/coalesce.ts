/**
 * Run at most once per `ms`, on the leading edge. Calls inside the window, or while a
 * run is in flight, get exactly one run afterwards. `run` must not reject.
 */
export function coalesce(run: () => Promise<unknown>, ms: number) {
  let stopped = false
  let lastAt = Number.NEGATIVE_INFINITY
  let running = false
  let again = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function kick(): void {
    if (stopped || timer !== undefined) return
    const wait = lastAt + ms - Date.now()
    if (wait > 0) {
      timer = setTimeout(() => {
        timer = undefined
        kick()
      }, wait)
      return
    }
    if (running) {
      again = true
      return
    }
    running = true
    lastAt = Date.now()
    void run().finally(() => {
      running = false
      if (!again) return
      again = false
      kick()
    })
  }
  return {
    kick,
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
