import { useEffect, useMemo } from "react"
import { markNeeds, markSeen, needsNow, type OpenNews, rowNews, type RowNews, setOpenNews, startMarks, useMarks, useOpenNews } from "@kiwi/channel/news.ts"
import { readerOf } from "@kiwi/channel/reader.ts"

import { isMuted } from "~/live/mute"
import type { HomeChannel } from "~/model"

interface Row {
  code: string
  room: string
  pk: string
  head?: number
}

export function useRowNews(channels: readonly Row[], muted: readonly string[], home: readonly Pick<HomeChannel, "code" | "asks" | "loading" | "behind">[]): (RowNews & { muted?: true })[] {
  const rows = useMemo(() => channels.map((r) => ({ code: r.code, reader: readerOf(r.room, r.pk), ...(r.head === undefined ? {} : { head: r.head }) })), [channels])
  const marks = useMarks()
  const openNews = useOpenNews()
  const waiting = useMemo(() => new Map(home.flatMap((h) => (h.loading ? [] : [[h.code, { found: h.asks.length, whole: !h.behind }] as const]))), [home])
  useEffect(() => startMarks(rows), [rows])
  useEffect(() => {
    for (const r of rows) {
      const live = waiting.get(r.code)
      if (live !== undefined) markNeeds(r.reader, needsNow(r.reader, live.found, live.whole))
    }
  }, [rows, waiting, marks])
  return useMemo(
    () =>
      rows.map((r) => {
        const seen = rowNews(r, marks, openNews)
        const live = seen.open ? undefined : waiting.get(r.code)
        const n = live === undefined ? seen : { ...seen, needs: needsNow(r.reader, live.found, live.whole) }
        return isMuted(muted, r.code) ? { ...n, fresh: false, count: n.mentions, muted: true as const } : n
      }),
    [rows, marks, openNews, muted, waiting]
  )
}

export function useNewsHere({ reader, unread, needs, mentions, top, shown, whole }: OpenNews & { top: number; shown: boolean; whole: boolean }): void {
  useEffect(() => {
    if (top > 0 && shown) markSeen(reader, top, needsNow(reader, needs, whole))
  }, [reader, top, needs, whole, shown])
  useEffect(() => setOpenNews({ reader, unread, needs: needsNow(reader, needs, whole), mentions }), [reader, unread, needs, whole, mentions])
  useEffect(() => () => setOpenNews(null), [reader])
}
