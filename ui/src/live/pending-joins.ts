import { useEffect } from "react"

import { isJoinBlip } from "@kiwi/app/join-blip.ts"
import { checkJoin } from "@kiwi/channel/join.ts"
import { loadPending, pendingChannels, type PendingJoin } from "@kiwi/channel/store.ts"
import { useSecrets } from "@kiwi/secrets/secrets.ts"

export const OPEN_POLL_MS = 2_000
const AWAY_POLL_MS = 15_000

export type JoinNews = { kind: "waiting"; code: string | null } | { kind: "declined" } | { kind: "unreachable" } | { kind: "failing"; why: string }

export function pollJoin(pending: PendingJoin, every: number, heard: (news: JoinNews) => void, check: typeof checkJoin = checkJoin): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const ask = async (): Promise<JoinNews | null> => {
    try {
      const got = await check(pending)
      if (got === "denied") return { kind: "declined" }
      return "access" in got ? null : { kind: "waiting", code: got.code }
    } catch (err) {
      return isJoinBlip(err) ? { kind: "unreachable" } : { kind: "failing", why: err instanceof Error ? err.message : String(err) }
    }
  }
  const tick = async (): Promise<void> => {
    const news = await ask()
    if (stopped || !news) return
    heard(news)
    if (news.kind !== "declined") timer = setTimeout(() => void tick(), every)
  }
  void tick()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

export const waitingJoins = (open: string | null): string =>
  pendingChannels()
    .filter((p) => p.code !== open)
    .map((p) => `${p.code} ${p.requestId}`)
    .sort()
    .join("\n")

export function watchJoins(joins: string, every: number = AWAY_POLL_MS, check: typeof checkJoin = checkJoin): () => void {
  const stops = joins.split("\n").flatMap((join) => {
    const pending = loadPending(join.split(" ")[0] ?? "")
    return pending ? [pollJoin(pending, every, () => {}, check)] : []
  })
  return () => {
    for (const stop of stops) stop()
  }
}

export function useWaitingJoins(open: string | null): void {
  useSecrets()
  const joins = waitingJoins(open)
  useEffect(() => watchJoins(joins), [joins])
}
