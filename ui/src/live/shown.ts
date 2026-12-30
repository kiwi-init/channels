import { useSyncExternalStore } from "react"

export function whileShown(run: () => void, every: number, hiddenEvery = Infinity): () => void {
  let last = Date.now()
  let timer: ReturnType<typeof setInterval> | undefined
  const go = () => {
    last = Date.now()
    run()
  }
  const tick = () => {
    if (!document.hidden || Date.now() - last >= hiddenEvery) go()
  }
  const arm = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = document.hidden && !Number.isFinite(hiddenEvery) ? undefined : setInterval(tick, every)
  }
  const back = () => {
    if (!document.hidden) go()
    arm()
  }
  arm()
  document.addEventListener("visibilitychange", back)
  return () => {
    if (timer !== undefined) clearInterval(timer)
    document.removeEventListener("visibilitychange", back)
  }
}

export function useShown(): boolean {
  return useSyncExternalStore(
    (l) => {
      document.addEventListener("visibilitychange", l)
      return () => document.removeEventListener("visibilitychange", l)
    },
    () => !document.hidden,
    () => true
  )
}
