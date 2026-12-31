import { useEffect, useRef } from "react"
import { isSent, markSeenIn, noteSent, seenIn } from "@kiwi/app/threads.ts"
import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { Reader } from "@kiwi/channel/reader.ts"

const WRITE_EVERY_MS = 45_000
const PULL_EVERY_MS = 60_000

const pulledAt = new Map<Reader, number>()

export function useMarksSync(ch: ChannelLink, reader: Reader, caughtUp: boolean): void {
  const whole = useRef(caughtUp)
  useEffect(() => {
    whole.current = caughtUp
  }, [caughtUp])
  useEffect(() => {
    let live = true
    let sending: Readonly<Record<string, number>> | null = null
    const take = (marks: Readonly<Record<string, number>> | null) => {
      if (live && marks) markSeenIn(reader, { ...marks })
    }
    const pull = () => {
      pulledAt.set(reader, Date.now())
      ch.syncMarks(seenIn(reader), { write: false, as: ch.pk })
        .then(take)
        .catch(() => {
          // Reading the note is a nicety: an app without it, or offline, keeps this device's own marks.
        })
    }
    const push = () => {
      const now = seenIn(reader)
      if (now === sending || isSent(reader, now)) return
      sending = now
      ch.syncMarks(now, { make: whole.current, as: ch.pk })
        .then((marks) => {
          if (sending === now) sending = null
          if (live && marks) noteSent(reader, now)
          take(marks)
        })
        .catch(() => {
          // A write that fails is tried again at the next blur or interval, with whatever has moved since.
          if (sending === now) sending = null
        })
    }
    const hidden = () => {
      if (document.visibilityState === "hidden") push()
    }
    if (Date.now() - (pulledAt.get(reader) ?? -Infinity) >= PULL_EVERY_MS) pull()
    window.addEventListener("focus", pull)
    window.addEventListener("blur", push)
    document.addEventListener("visibilitychange", hidden)
    const every = window.setInterval(push, WRITE_EVERY_MS)
    return () => {
      live = false
      window.removeEventListener("focus", pull)
      window.removeEventListener("blur", push)
      document.removeEventListener("visibilitychange", hidden)
      window.clearInterval(every)
    }
  }, [ch, reader])
}
