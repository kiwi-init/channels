import { useEffect, useEffectEvent } from "react"

import { dialogOpen, mod } from "~/kit/keys"
import { useApp, useGo } from "~/nav"
import { askedTiles, projectCards } from "~/v2/parts"

type Keyed = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">

export const stepOf = (e: Keyed, mac?: boolean): -1 | 1 | null => (mod(e, mac) && e.altKey && !e.shiftKey ? (e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : null) : null)

export function stepChannel(codes: readonly string[], here: string | null, step: -1 | 1): string | null {
  if (!codes.length) return null
  const at = here ? codes.indexOf(here) : -1
  if (at < 0) return step === 1 ? codes[0]! : codes[codes.length - 1]!
  return codes[at + step] ?? null
}

export function useStepKeys(): void {
  const { app } = useApp()
  const go = useGo()
  const step = useEffectEvent((e: KeyboardEvent) => {
    const by = stepOf(e)
    if (!by || dialogOpen()) return
    const to = stepChannel(
      [...projectCards(app.channels, app.home, app.channel), ...askedTiles(app.channels)].map((c) => c.code),
      app.channel?.code ?? null,
      by
    )
    e.preventDefault()
    if (to) go({ to: "channel", code: to })
  })
  useEffect(() => {
    window.addEventListener("keydown", step)
    return () => window.removeEventListener("keydown", step)
  }, [])
}
