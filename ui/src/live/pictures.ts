import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { isRasterMime, type ImageAttachment, type Message as Wire } from "@kiwi/core/protocol.ts"
import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { Pictures } from "~/live/map"
import { keepPictureSize, pictureSize } from "~/live/picture-sizes"
import type { Image as Picture, ImageSpot, PictureSize } from "~/model"

const RETRIES = 3
const RETRY_MS = 5_000

export type Entry = { state: "loading" } | { state: "ready"; picture: Picture } | { state: "failed" } | { state: "gone" }

const pause = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms))

const loaders = new Map<string, (spot: string) => void>()

export const loadPicture = (code: string, spot: string): void => loaders.get(code)?.(spot)

async function picture(ch: ChannelLink, img: ImageAttachment, id: string): Promise<Picture | null> {
  if (!isRasterMime(img.mime)) return null
  const data = img.data ?? (await ch.image(img))
  if (!data) return null
  const url = `data:${img.mime};base64,${data}`
  const { width, height } = await import("~/chat/image-button").then((m) => m.warmFeed(id, url))
  keepPictureSize(id, { width, height })
  return { url, width, height, alt: img.name, id }
}

export function spotOf(entry: Entry | undefined, spot: string, alt: string, size?: PictureSize): Picture | ImageSpot {
  if (entry?.state === "ready") return entry.picture
  if (entry?.state === "failed" || entry?.state === "gone") return { spot, alt, state: entry.state }
  return { spot, alt, state: "waiting", ...(size ? { size } : {}) }
}

const shown = (entry: Entry | undefined): string => (entry?.state === "ready" ? "ready" : entry?.state === "failed" ? "failed" : entry?.state === "gone" ? "gone" : "waiting")

export const showsAnew = (was: Entry | undefined, next: Entry): boolean => shown(was) !== shown(next)

export function usePictures(code: string, ch: ChannelLink, messages: readonly Wire[]): Pictures {
  const cache = useRef(new Map<string, Entry>())
  const bySeq = useRef(new Map<number, Wire>())
  const live = useRef(true)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    bySeq.current = new Map(messages.map((m) => [m.seq, m]))
  }, [messages])

  const load = useCallback(
    (spot: string) => {
      const was = cache.current.get(spot)
      if (was && was.state !== "failed") return
      const [seq, i] = spot.split(":").map(Number)
      const img = bySeq.current.get(seq ?? -1)?.imgs?.[i ?? -1]
      if (!img) return
      const settle = (entry: Entry) => {
        const anew = showsAnew(cache.current.get(spot), entry)
        cache.current.set(spot, entry)
        if (live.current && anew) setVersion((v) => v + 1)
      }
      settle({ state: "loading" })
      void (async () => {
        for (let tries = 0; ; tries++) {
          try {
            const p = await picture(ch, img, img.ref?.id ?? `${code}:${spot}`)
            return settle(p ? { state: "ready", picture: p } : { state: "gone" })
          } catch {
            // The relay or the decoder failed this time: try again a few times, then offer Retry.
            if (tries >= RETRIES) return settle({ state: "failed" })
            await pause(RETRY_MS)
            if (!live.current) return
          }
        }
      })()
    },
    [ch, code]
  )

  useEffect(() => {
    live.current = true
    loaders.set(code, load)
    return () => {
      live.current = false
      if (loaders.get(code) === load) loaders.delete(code)
    }
  }, [code, load])

  return useMemo(
    () => ({ version, get: (seq: number, i: number, alt: string, id?: string) => spotOf(cache.current.get(`${seq}:${i}`), `${seq}:${i}`, alt, pictureSize(id ?? `${code}:${seq}:${i}`)) }),
    [code, version]
  )
}
