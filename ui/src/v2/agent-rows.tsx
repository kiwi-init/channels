import { createContext, useCallback, useMemo, useState, type ReactNode } from "react"
import type { AgentDoing } from "@kiwi/core/agent-session.ts"

import { useNames, useTaskIds } from "~/chat/conversation"
import { useDoingNow } from "~/live/doing-now"
import type { Channel, Person } from "~/model"
import { placeRows, type PlacedRow, type Said } from "~/v2/session-rows"
import { PAGE, useSession } from "~/v2/use-session"

const MOST = 3_200

export interface AgentRows {
  code: string
  agent: string
  name: string
  rows: readonly PlacedRow[]
  ready: boolean
  working: boolean
  names: ReadonlyMap<string, string>
  tasks: ReadonlySet<number>
  more: boolean
  reach: (at: number) => void
  earlier: () => void
}

export interface AgentNow {
  channel: Channel
  person: Person
  doing: AgentDoing
}

export const AgentRowsContext = createContext<AgentRows | null>(null)
export const AgentNowContext = createContext<AgentNow | null>(null)

const NONE: readonly PlacedRow[] = []

export function AgentSession({ channel, person, name, said, children }: { channel: Channel; person: Person; name: string; said: Said; children: ReactNode }) {
  const { code } = channel
  const agent = person.name
  const all = useDoingNow(code)
  const doing = all?.get(agent)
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
  const earlier = useCallback(() => setLimit((n) => n + PAGE * 2), [])
  const rows = useMemo(() => (read ? placeRows(read.rows, said, working) : NONE), [read, said, working])
  const hosted = all === undefined || !!doing
  const ready = !!read
  const more = !!read?.more
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const value = useMemo(
    (): AgentRows | null => (hosted ? { code, agent, name, rows, ready, working, names, tasks, more, reach, earlier } : null),
    [hosted, code, agent, name, rows, ready, working, names, tasks, more, reach, earlier]
  )
  const now = useMemo((): AgentNow | null => (doing ? { channel, person, doing } : null), [channel, person, doing])
  return (
    <AgentRowsContext.Provider value={value}>
      <AgentNowContext.Provider value={now}>{children}</AgentNowContext.Provider>
    </AgentRowsContext.Provider>
  )
}
