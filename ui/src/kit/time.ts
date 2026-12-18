import { useEffect, useState } from "react"

import { span, t } from "~/i18n/i18n"

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const WEEK = 7 * DAY

const locales = (): string[] => {
  const lang = typeof document === "undefined" ? "" : document.documentElement.lang
  return lang && lang !== "en" ? [lang] : []
}

let clocks: { lang: string; format: Intl.DateTimeFormat } | null = null

const formats = new Map<string, Intl.DateTimeFormat>()

export function dateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locales().join()}|${JSON.stringify(options)}`
  let format = formats.get(key)
  if (!format) formats.set(key, (format = new Intl.DateTimeFormat(locales(), options)))
  return format
}

const SUNDAY = Date.UTC(2026, 11, 13, 12)

export const weekdayName = (fromSunday: number): string => dateFormat({ weekday: "short", timeZone: "UTC" }).format(SUNDAY + fromSunday * DAY)

export function clock(at: number): string {
  const lang = locales().join()
  if (clocks?.lang !== lang) clocks = { lang, format: new Intl.DateTimeFormat(locales(), { hour: "numeric", minute: "2-digit" }) }
  return (Number.isFinite(at) ? clocks.format.format(at) : new Date(at).toLocaleTimeString(locales(), { hour: "numeric", minute: "2-digit" })).replace("\u202f", "\u00a0")
}

export function ageOf(at: number, now = Date.now()): "now" | "recent" | "date" {
  const d = now - at
  return d < MIN ? "now" : d < WEEK ? "recent" : "date"
}

export function ago(at: number, now = Date.now()): string {
  const d = Math.max(0, now - at)
  if (d < MIN) return t("kit.time.now")
  if (d < HOUR) return span(Math.floor(d / MIN), "minute")
  if (d < DAY) return span(Math.floor(d / HOUR), "hour")
  if (d < WEEK) return span(Math.floor(d / DAY), "day")
  return new Date(at).toLocaleDateString(locales(), { month: "short", day: "numeric" })
}

export function lasting(ms: number): string {
  const d = Math.max(MIN, ms)
  const minutes = Math.round(d / MIN)
  if (minutes < 60) return span(minutes, "minute")
  const hours = Math.round(d / HOUR)
  if (hours < 48) return span(hours, "hour")
  return span(Math.round(d / DAY), "day")
}

export function day(at: number, now = Date.now()): string {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  if (at >= start.getTime()) return t("kit.time.today")
  const yesterday = new Date(start)
  yesterday.setDate(start.getDate() - 1)
  yesterday.setHours(0, 0, 0, 0)
  if (at >= yesterday.getTime()) return t("kit.time.yesterday")
  return new Date(at).toLocaleDateString(locales(), { weekday: "long", month: "short", day: "numeric" })
}

export const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString()

export function useNow(every: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (every === null) return
    const page = typeof document === "undefined" ? null : document
    let timer: ReturnType<typeof setInterval> | undefined
    const tick = () => setNow(Date.now())
    const run = () => {
      clearInterval(timer)
      timer = page?.hidden ? undefined : setInterval(tick, every)
    }
    const wake = () => {
      if (!page?.hidden) tick()
      run()
    }
    run()
    page?.addEventListener("visibilitychange", wake)
    return () => {
      clearInterval(timer)
      page?.removeEventListener("visibilitychange", wake)
    }
  }, [every])
  return now
}
