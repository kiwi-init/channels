export const FOCUS_GAP_MS = 10_000
export const SOON_MS = 2_000
const ASK_TRIES = 8

export function askAgain(ask: (again: boolean) => Promise<number | null>): { load: () => void; stop: () => void } {
  let stopped = false
  let asking = false
  let wanted = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = (left: number, again: boolean): void => {
    asking = true
    void ask(again)
      .catch(() => SOON_MS)
      .then((wait) => {
        asking = false
        if (stopped) return
        if (wanted) {
          wanted = false
          run(ASK_TRIES, false)
        } else if (left > 0 && wait !== null) timer = setTimeout(() => run(left - 1, true), wait)
      })
  }
  return {
    load: () => {
      clearTimeout(timer)
      if (asking) wanted = true
      else run(ASK_TRIES, false)
    },
    stop: () => {
      stopped = true
      clearTimeout(timer)
    },
  }
}

export function paced<T>(run: () => Promise<T>, took: (value: T) => void, gapMs: number = FOCUS_GAP_MS, now: () => number = Date.now): () => void {
  let asking = false
  let last = -Infinity
  return () => {
    if (asking || now() - last < gapMs) return
    asking = true
    void run()
      .then(
        (value) => {
          last = now()
          took(value)
        },
        () => {}
      )
      .finally(() => (asking = false))
  }
}
