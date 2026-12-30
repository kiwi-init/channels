import { useEffect } from "react"

import { loadMember } from "@kiwi/channel/store.ts"
import { linkOf } from "@kiwi/channel/channel-ops.ts"
import { bridge, type DeviceNewsView } from "@kiwi/secrets/secrets.ts"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { signInTurn } from "~/live/sign-in"
import { whileShown } from "~/live/shown"
import { store } from "~/live/value"

const POST_EVERY_MS = 30_000
const POST_HIDDEN_EVERY_MS = 600_000
const UNSENT_PASSES = 2
const TOLD_KEY = "mc.devices.told"

export const deviceNews = store<DeviceNewsView | null>(null)

let kick: (() => void) | null = null

export const postDevicesNow = (): void => kick?.()

function told(): Set<string> {
  try {
    const got: unknown = JSON.parse(localStorage.getItem(TOLD_KEY) ?? "[]")
    return new Set(Array.isArray(got) ? got.filter((x): x is string => typeof x === "string") : [])
  } catch {
    // Storage is off or the value is damaged: a notice may show once more, which is better than never.
    return new Set()
  }
}

let placing: Promise<string[]> | null = null
let unsentFor = 0

function tellUnsent(news: DeviceNewsView): void {
  unsentFor = news.unsent ? unsentFor + 1 : 0
  if (unsentFor === UNSENT_PASSES) announce(t("live.devices.unsent"), "error")
}

function tell(news: DeviceNewsView): void {
  const seen = told()
  const fresh: string[] = []
  if (news.removed) {
    const key = `removed:${news.removed.by}`
    if (!seen.has(key)) {
      fresh.push(key)
      announce(news.removed.wiped ? t("live.devices.wiped", { by: news.removed.by }) : t("live.devices.removed", { by: news.removed.by }))
    }
  }
  for (const r of news.revokes) {
    const key = `${r.device}:${r.at}`
    if (!r.older || seen.has(key)) continue
    fresh.push(key)
    announce(t("live.devices.revoked", { by: r.by, label: r.label }))
  }
  if (!fresh.length) return
  try {
    localStorage.setItem(TOLD_KEY, JSON.stringify([...seen, ...fresh]))
  } catch {
    // Storage is off: the notice shows again next time, which is better than never.
  }
}

export function useDeviceLists(codes: readonly string[]): void {
  const key = codes.join(" ")
  useEffect(() => {
    let live = true
    const pass = async () => {
      const signIn = signInTurn()
      const over = () => !live || signIn.over()
      const b = bridge()
      if (!b?.deviceNews) return
      const news = await b.deviceNews().catch(() => null)
      if (over()) return
      if (JSON.stringify(news) !== JSON.stringify(deviceNews.get())) deviceNews.set(news)
      if (!news) return
      tell(news)
      tellUnsent(news)
      const codes = key ? key.split(" ") : []
      if (!codes.length) return
      const { goneOwn, placeList, postBranches, postList } = await import("@kiwi/app/device-lists.ts")
      for (const code of codes) {
        const m = loadMember(code)
        if (over()) return
        if (!m) continue
        const link = linkOf(m)
        await postList(code, news.links, link).catch(() => false)
        if (over()) return
        await postBranches(code, news.links, news.branches ?? [], link).catch(() => 0)
        if (over()) return
        await goneOwn(code, { links: news.links, branches: news.branches ?? [] }, link).catch(() => [])
      }
      if (over()) return
      placing ??= placeList(codes, news.links, (code) => {
        const m = over() ? null : loadMember(code)
        return m && !m.relay ? linkOf(m) : null
      }).finally(() => (placing = null))
      await placing
    }
    kick = () => void pass()
    void pass()
    const stop = whileShown(() => void pass(), POST_EVERY_MS, POST_HIDDEN_EVERY_MS)
    return () => {
      live = false
      kick = null
      stop()
    }
  }, [key])
}
