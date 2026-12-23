const FIRST_MS = 2_000
const MOST_MS = 30_000

export interface Asking {
  now: () => void
  stop: () => void
}

export function keepAsking(ask: () => Promise<boolean>, first: number = FIRST_MS, most: number = MOST_MS): Asking {
  let timer: ReturnType<typeof setTimeout> | undefined
  let wait = first
  let asking = false
  let wanted = false
  let over = false
  const run = async (): Promise<void> => {
    clearTimeout(timer)
    asking = true
    const settled = await ask().catch(() => false)
    asking = false
    if (over) return
    if (settled) return void (over = true)
    if (wanted) {
      wanted = false
      return run()
    }
    timer = setTimeout(() => void run(), wait)
    wait = Math.min(wait * 2, most)
  }
  return {
    now: () => {
      if (over) return
      wait = first
      if (asking) wanted = true
      else void run()
    },
    stop: () => {
      over = true
      clearTimeout(timer)
    },
  }
}
