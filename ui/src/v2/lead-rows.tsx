import { createContext, useCallback, useMemo, useState, type ReactNode } from "react"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { useDoingNow } from "~/live/doing-now"
import { PAGE, useSession } from "~/v2/use-session"

const MOST = 3_200

export interface LeadRows {
  code: string
  agent: string
  name: string
  rows: readonly SessionRow[]
  working: boolean
  reach: (at: number) => void
}

export const LeadRowsContext = createContext<LeadRows | null>(null)

export function LeadSession({ code, agent, name, children }: { code: string; agent: string; name: string; children: ReactNode }) {
  const doing = useDoingNow(code)?.get(agent)
  const [limit, setLimit] = useState(PAGE)
  const read = useSession(code, agent, limit, !!doing)
  const working = doing?.working ?? false
  const reach = useCallback(
    (at: number) => {
      const first = read?.rows[0]
      if (read?.more && read.limit === limit && limit < MOST && first && at < first.at) setLimit(limit * 4)
    },
    [read, limit]
  )
  const value = useMemo(() => (read ? { code, agent, name, rows: read.rows, working, reach } : null), [code, agent, name, read, working, reach])
  return <LeadRowsContext.Provider value={value}>{children}</LeadRowsContext.Provider>
}
