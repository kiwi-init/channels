import { useEffect, useState } from "react"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { useActions } from "~/nav"
import { keepRows } from "~/v2/session-rows"

export const PAGE = 200
const LIVE_MS = 1_000
const REST_MS = 3_000

export interface Read {
  rows: SessionRow[]
  more: boolean
  limit: number
}

export function useSession(code: string, agent: string, limit: number, on = true): Read | null {
  const ask = useActions().agentSession
  const [read, setRead] = useState<Read | null>(null)
  useEffect(() => {
    if (!on) return
    let live = true
    let seen: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let asks = 0
    const look = async () => {
      clearTimeout(timer)
      if (!live || document.hidden) return
      const mine = ++asks
      let wait = REST_MS
      try {
        const got = await ask(code, { agent, limit, ...(seen ? { seen } : {}) })
        if (!live || mine !== asks) return
        if (got?.hosted && got.working) wait = LIVE_MS
        if (got?.hosted && "rows" in got) {
          seen = got.seen ?? undefined
          setRead((was) => {
            const rows = keepRows(was?.rows ?? [], got.rows)
            if (was && was.more === got.more && was.limit === limit && rows.length === was.rows.length && rows.every((r, i) => r === was.rows[i])) return was
            return { rows, more: got.more, limit }
          })
        } else if (!got?.hosted) setRead((was) => was ?? { rows: [], more: false, limit })
      } catch {
        // The daemon is restarting or busy: what was read stays, and the next look asks again.
        if (!live || mine !== asks) return
        setRead((was) => was ?? { rows: [], more: false, limit })
      }
      if (!document.hidden) timer = setTimeout(look, wait)
    }
    const back = () => {
      if (document.hidden) clearTimeout(timer)
      else void look()
    }
    void look()
    document.addEventListener("visibilitychange", back)
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", back)
    }
  }, [ask, code, agent, limit, on])
  return on ? read : null
}
