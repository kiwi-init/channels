import type { Go } from "~/nav"

type Open = (g: Go) => void

export function linkTaker(joined: (code: string) => boolean): { take: (go: Open, code: string, jump?: true) => void; know: (go: Open, known: boolean) => void } {
  let known = false
  let kept: string | null = null
  const take = (go: Open, code: string, jump?: true): void => {
    kept = null
    if (joined(code)) return go({ to: "channel", code, ...(jump ? { jump } : {}) })
    if (known) return go({ to: "invite", code })
    kept = code
  }
  return {
    take,
    know: (go, now) => {
      known = now
      if (!known || kept === null) return
      const code = kept
      kept = null
      take(go, code)
    },
  }
}
