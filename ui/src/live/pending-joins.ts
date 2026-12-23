import { useEffect } from "react"

import { isJoinBlip } from "@kiwi/app/join-blip.ts"
import { checkJoin } from "@kiwi/channel/join.ts"
import { loadPending, pendingChannels, type PendingJoin } from "@kiwi/channel/store.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"

export const OPEN_POLL_MS = 2_000
const AWAY_POLL_MS = 15_000

export type JoinNews = { kind: "waiting"; code: string | null } | { kind: "declined" } | { kind: "unreachable" } | { kind: "failing" }

type Heard = (news: JoinNews) => void

interface Poll {
  heard: Set<Heard>
  hear: (heard: Heard) => () => void
  stop: () => void
}

const keyOf = (p: PendingJoin): string => `${p.code} ${p.requestId}`

async function newsOf(pending: PendingJoin): Promise<JoinNews | null> {
  try {
    const got = await checkJoin(pending)
    if (got === "denied") return { kind: "declined" }
    return "access" in got ? null : { kind: "waiting", code: got.code }
  } catch (err) {
    return { kind: isJoinBlip(err) ? "unreachable" : "failing" }
  }
}

function startPoll(pending: PendingJoin): Poll {
  const heard = new Set<Heard>()
  let last: JoinNews | null = null
  let phase: "asking" | "waiting" | "over" = "waiting"
  let timer: ReturnType<typeof setTimeout> | undefined
  const ended = () => phase === "over"
  const ask = async (): Promise<void> => {
    clearTimeout(timer)
    phase = "asking"
    const news = await newsOf(pending)
    if (ended()) return
    if (!news || news.kind === "declined") phase = "over"
    else {
      phase = "waiting"
      timer = setTimeout(() => void ask(), heard.size ? OPEN_POLL_MS : AWAY_POLL_MS)
    }
    if (!news) return
    last = news
    for (const tell of heard) tell(news)
  }
  void ask()
  return {
    heard,
    hear: (tell) => {
      heard.add(tell)
      if (last) tell(last)
      if (phase === "waiting") void ask()
      return () => void heard.delete(tell)
    },
    stop: () => {
      phase = "over"
      clearTimeout(timer)
    },
  }
}

const polls = new Map<string, Poll>()

function pollOf(pending: PendingJoin): Poll {
  const key = keyOf(pending)
  const was = polls.get(key)
  if (was) return was
  const made = startPoll(pending)
  polls.set(key, made)
  return made
}

export const hearJoin = (pending: PendingJoin, heard: Heard): (() => void) => pollOf(pending).hear(heard)

export function watchJoins(all: readonly PendingJoin[]): void {
  const wanted = new Set(all.map(keyOf))
  for (const [key, poll] of polls)
    if (!wanted.has(key)) {
      poll.stop()
      polls.delete(key)
    }
  for (const pending of all) pollOf(pending)
}

export function useWaitingJoins(): void {
  useSecrets()
  const waiting = pendingChannels().map(keyOf).sort().join("\n")
  useEffect(() => watchJoins(waiting.split("\n").flatMap((key) => loadPending(key.split(" ")[0] ?? "") ?? [])), [waiting])
  useEffect(() => () => watchJoins([]), [])
}
