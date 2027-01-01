import { onRuns, openedRun, type Run } from "~/live/store"

export interface ChatStay {
  here: () => Run | null
  back: () => Promise<void>
  end: () => void
}

export function stayIn(code: string): ChatStay {
  let hasLeft = !openedRun(code)
  const waiting = new Set<() => void>()
  const off = onRuns(() => {
    const run = openedRun(code)
    if (!run) hasLeft = true
    else if (run.synced) hasLeft = false
    if (hasLeft) return
    for (const go of waiting) go()
    waiting.clear()
  })
  return {
    here: () => (hasLeft ? null : openedRun(code)),
    back: () => (hasLeft ? new Promise((go) => waiting.add(go)) : Promise.resolve()),
    end: off,
  }
}
