import { useEffect, useMemo } from "react"
import { markNeeds, markSeen, needsNow, type OpenNews, rowNews, type RowNews, setOpenNews, startMarks, useMarks, useOpenNews } from "@kiwi/channel/news.ts"

import { isMuted } from "~/live/mute"
import type { HomeChannel } from "~/model"

interface Row {
  code: string
  room: string
  head?: number
}

export function useRowNews(rows: Row[], muted: readonly string[], home: readonly Pick<HomeChannel, "code" | "asks" | "loading" | "behind">[]): (RowNews & { muted?: true })[] {
  const marks = useMarks()
  const openNews = useOpenNews()
  const waiting = useMemo(() => new Map(home.flatMap((h) => (h.loading ? [] : [[h.code, { found: h.asks.length, whole: !h.behind }] as const]))), [home])
  useEffect(() => startMarks(rows), [rows])
  useEffect(() => {
    for (const r of rows) {
      const live = waiting.get(r.code)
      if (live !== undefined) markNeeds(r.room, needsNow(r.room, live.found, live.whole))
    }
  }, [rows, waiting, marks])
  return useMemo(
    () =>
      rows.map((r) => {
        const seen = rowNews(r, marks, openNews)
        const live = seen.open ? undefined : waiting.get(r.code)
        const n = live === undefined ? seen : { ...seen, needs: needsNow(r.room, live.found, live.whole) }
        return isMuted(muted, r.code) ? { ...n, fresh: false, count: n.mentions, muted: true as const } : n
      }),
    [rows, marks, openNews, muted, waiting]
  )
}

export function useNewsHere({ room, unread, needs, mentions, top, shown, whole }: OpenNews & { top: number; shown: boolean; whole: boolean }): void {
  useEffect(() => {
    if (top > 0 && shown) markSeen(room, top, needsNow(room, needs, whole))
  }, [room, top, needs, whole, shown])
  useEffect(() => setOpenNews({ room, unread, needs: needsNow(room, needs, whole), mentions }), [room, unread, needs, whole, mentions])
  useEffect(() => () => setOpenNews(null), [room])
}
