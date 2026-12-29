import { createContext, useCallback, useMemo, useState, type ReactNode } from "react"

import { useDoingNow } from "~/live/doing-now"
import { placeRows, type PlacedRow } from "~/v2/session-rows"
import { PAGE, useSession } from "~/v2/use-session"

const MOST = 3_200

export interface LeadRows {
  code: string
  agent: string
  name: string
  rows: readonly PlacedRow[]
  working: boolean
  reach: (at: number) => void
}

export const LeadRowsContext = createContext<LeadRows | null>(null)

export function LeadSession({ code, agent, name, posts, children }: { code: string; agent: string; name: string; posts: readonly number[]; children: ReactNode }) {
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
  const rows = useMemo(() => (read ? placeRows(read.rows, posts, working) : null), [read, posts, working])
  const value = useMemo(() => (rows ? { code, agent, name, rows, working, reach } : null), [code, agent, name, rows, working, reach])
  return <LeadRowsContext.Provider value={value}>{children}</LeadRowsContext.Provider>
}
