import { useCallback, useEffect, useState } from "react"

import type { OwnAgentView } from "../../../desktop/src/bridge.ts"
import { agentPort } from "./port.ts"

const EVERY_MS = 2_000

let last: OwnAgentView[] = []

export function useOwnAgent(code: string, name: string | null): { agent: OwnAgentView | null; refresh: () => void } {
  const [list, setList] = useState<OwnAgentView[]>(last)
  const [asked, setAsked] = useState(0)
  useEffect(() => {
    const port = agentPort()
    if (!port || !name) return
    let live = true
    let timer = 0
    const tick = (): void => {
      void port
        .agents()
        .then(
          (got) => {
            last = got
            if (live) setList(got)
          },
          () => live && setList([])
        )
        .finally(() => {
          if (live) timer = window.setTimeout(tick, EVERY_MS)
        })
    }
    tick()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [name, asked])
  const refresh = useCallback(() => setAsked((n) => n + 1), [])
  return { agent: list.find((a) => a.seat?.code === code && a.seat.as === name) ?? null, refresh }
}
