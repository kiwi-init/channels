import { loadMember } from "@kiwi/channel/store.ts"
import { onSecrets } from "@kiwi/secrets/secrets.ts"

import { onRuns, openedRun, type Run } from "~/live/store"

export interface ChatStay {
  here: () => Run | null
  isOver: () => boolean
  back: () => Promise<void>
  end: () => void
}

export function stayIn(code: string): ChatStay {
  let hasLeft = !openedRun(code)
  let isOver = !loadMember(code)
  const waiting = new Set<() => void>()
  const goOn = (): void => {
    for (const go of waiting) go()
    waiting.clear()
  }
  const offRuns = onRuns(() => {
    const run = openedRun(code)
    if (!run) hasLeft = true
    else if (run.synced) hasLeft = false
    if (!hasLeft) goOn()
  })
  const offList = onSecrets(() => {
    if (loadMember(code)) return
    isOver = true
    goOn()
  })
  return {
    here: () => (hasLeft ? null : openedRun(code)),
    isOver: () => isOver,
    back: () => (hasLeft && !isOver ? new Promise((go) => waiting.add(go)) : Promise.resolve()),
    end: () => {
      offRuns()
      offList()
    },
  }
}
