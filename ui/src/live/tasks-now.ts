import { useMemo, useState } from "react"

import type { Message as Wire } from "@kiwi/core/protocol.ts"
import type { ChannelState } from "@kiwi/core/state.ts"
import { useNow } from "~/kit/time"
import { useBoard, useStable } from "~/live/board"
import { useKept } from "~/live/keep"
import { historyCache, historyOf, tasksFrom } from "~/live/map"
import type { Task } from "~/model"
import { TASK_TICK_MS } from "~/tasks/tick"

const idOf = (task: Task): number => task.id

export function useTasksNow(state: ChannelState, held: ReadonlySet<number>, me: string, messages: readonly Wire[], every: number = TASK_TICK_MS): Task[] {
  const now = useNow(every)
  const board = useBoard(state)
  const [cache] = useState(historyCache)
  const history = useStable(useMemo(() => historyOf(state, messages, me, cache), [state, messages, me, cache]))
  const holding = useStable(held)
  return useKept(
    useMemo(() => tasksFrom(board, holding, me, history, now), [board, holding, me, history, now]),
    idOf
  )
}
