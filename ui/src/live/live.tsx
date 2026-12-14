import { Suspense, useEffect, useMemo, useRef, useState } from "react"

import type { HarnessRow } from "@kiwi/core/harnesses.ts"
import type { Personality } from "@kiwi/core/personality.ts"
import { openAt } from "@kiwi/core/open-link.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import { useAutoApproval } from "@kiwi/app/auto-approval.ts"
import { parseHash } from "@kiwi/channel/hash.ts"
import { allMembers, loadMember, loadPending } from "@kiwi/channel/store.ts"
import { useChannelList, type ChannelRow } from "@kiwi/channel/list.ts"
import { joinCodeFromLink } from "@kiwi/app/deep-link.ts"
import { adoptThisComputer } from "@kiwi/app/computers.ts"
import { useIcons, useMemberIcons } from "@kiwi/app/icons.ts"
import { lastChannel, rememberChannel, reopenable } from "@kiwi/app/last-channel.ts"
import { isMuted } from "~/live/mute"
import { badgeTotal, markNeeds, newsTotal, rowNews, startMarks, useMarks, useOpenNews, useTabNews } from "@kiwi/channel/news.ts"
import { useOwnPersonalities } from "@kiwi/app/personalities.ts"
import { bridge, useSecrets } from "@kiwi/secrets/secrets.ts"
import { useAccount, useEnrolling, useGithubGate, useGithubSignIn } from "~/live/account"
import { makeActions } from "~/live/actions"
import { OpenMember, type View } from "~/live/channel"
import { iconUrl } from "~/live/icon"
import { hashTarget, messageOfLink, openTarget, type OpenTarget } from "~/live/links"
import { openFromNote, openMessage, openTask } from "~/live/open-message"
import { harnessChoices } from "~/live/harness-rows"
import { OpenPending, pendingTitle } from "~/live/pending"
import { usePrefs } from "~/live/prefs"
import { useComputer } from "~/live/computer"
import { useDeviceLists } from "~/live/devices"
import { useGone, useHome, useOpened } from "~/live/store"
import type { App, ChannelTile, HomeChannel } from "~/model"
import { useOwned } from "~/live/owned"
import { t } from "~/i18n/i18n"
import { later } from "~/kit/later"
import { announce } from "~/kit/toasts"
import type { Go } from "~/nav"

const HomeMembers = later(() => import("~/live/home").then((m) => m.HomeMembers))

const STATE: Record<ChannelRow["state"], ChannelTile["state"]> = { member: "member", pending: "waiting", agents: "gone", elsewhere: "gone" }

function useTiles(rows: ChannelRow[], muted: readonly string[], home: readonly HomeChannel[]): ChannelTile[] {
  const marks = useMarks()
  const openNews = useOpenNews()
  const icons = useIcons()
  const owned = useOwned()
  const waiting = useMemo(() => new Map(home.flatMap((h) => (h.loading ? [] : [[h.code, h.asks.length] as const]))), [home])
  const news = useMemo(
    () =>
      rows.map((r) => {
        const seen = rowNews(r, marks, openNews)
        const live = seen.open ? undefined : waiting.get(r.code)
        const n = live === undefined ? seen : { ...seen, needs: live }
        return isMuted(muted, r.code) ? { ...n, fresh: false, count: n.mentions, muted: true } : n
      }),
    [rows, marks, openNews, muted, waiting]
  )
  useEffect(() => startMarks(rows), [rows])
  useEffect(() => {
    for (const r of rows) {
      const live = waiting.get(r.code)
      if (live !== undefined) markNeeds(r.room, live)
    }
  }, [rows, waiting, marks])
  useTabNews(newsTotal(news), badgeTotal(news))
  return useMemo(
    () =>
      rows.map((r, i): ChannelTile => {
        const n = news[i]
        const icon = iconUrl(icons.get(r.room))
        return {
          code: r.code,
          title: r.state === "pending" ? pendingTitle(r.code) : r.title,
          ...(icon ? { icon } : {}),
          state: STATE[r.state],
          unread: n ? (n.open ? n.count : n.fresh ? 1 : 0) : 0,
          needsYou: n?.needs ?? 0,
          last: r.ts,
          ...(n && "muted" in n ? { muted: true as const } : {}),
          ...(owned[r.code] === undefined ? {} : { own: owned[r.code] }),
          ...(r.head === undefined ? {} : { head: r.head }),
        }
      }),
    [rows, news, icons, owned]
  )
}

function useHarnesses(): App["harnesses"] {
  const [rows, setRows] = useState<HarnessRow[]>([])
  useEffect(() => {
    const b = bridge()
    if (!b) return
    let live = true
    const load = () =>
      void b.harnesses().then(
        (r) => live && setRows(r),
        () => {}
      )
    load()
    window.addEventListener("focus", load)
    return () => {
      live = false
      window.removeEventListener("focus", load)
    }
  }, [])
  return useMemo(() => harnessChoices(rows), [rows])
}

function usePersonas(own: Personality[]): App["personas"] {
  return useMemo(() => [...PRESETS, ...own].map((p) => ({ id: p.id, label: p.name, about: p.instructions.split(/(?<=\.)\s/)[0] ?? "" })), [own])
}

function useDuties(rows: ChannelRow[], person: string | undefined) {
  useAutoApproval(rows)
  const members = useMemo(() => rows.filter((r) => r.state === "member").map((r) => r.code), [rows])
  useMemberIcons(members)
  useDeviceLists(members)
  useEffect(() => {
    if (person) void adoptThisComputer().catch(() => {})
  }, [person])
}

export function useLive(open: string | null): App {
  const account = useAccount()
  const rows = useChannelList()
  const prefs = usePrefs()
  const home = useHome()
  const channels = useTiles(rows, prefs.muted, home)
  useDuties(rows, useSecrets().person?.pk)
  const opened = useOpened()
  const harnesses = useHarnesses()
  const ownPersonalities = useOwnPersonalities()
  const personas = usePersonas(ownPersonalities)
  const computer = useComputer()
  const enrolling = useEnrolling()
  const signIn = useGithubSignIn()
  const actions = useMemo(() => makeActions(), [])
  const channel = opened && opened.code === open ? opened.channel : null
  const lost = useGone()
  const gone = !channel && lost && lost.code === open ? lost : null
  return useMemo(
    () => ({ account, channels, home, channel, ...(gone ? { gone } : {}), prefs, harnesses, personas, ownPersonalities, computer, enrolling, signIn, actions }),
    [account, channels, home, channel, gone, prefs, harnesses, personas, ownPersonalities, computer, enrolling, signIn, actions]
  )
}

function openHere(target: OpenTarget, showChannel: (code: string) => void): void {
  if (target.kind === "unknown") return announce(t("live.open.not.here"))
  showChannel(target.code)
  if (target.kind === "ask") openMessage(target.code, target.seq, true)
  if (target.kind === "task") openTask(target.code, target.task)
}

function useOpenLinks(go: (g: Go) => void, ready: boolean) {
  const take = useRef<(code: string, jump?: true) => void>(() => {})
  useEffect(() => {
    take.current = (code: string, jump?: true) => {
      if (loadMember(code) || loadPending(code)) return go({ to: "channel", code, ...(jump ? { jump } : {}) })
      go({ to: "invite", code })
    }
  }, [go])
  useEffect(() => {
    if (!ready) return
    const fromHash = () => {
      const { hash, seq } = hashTarget(location.hash)
      const { code } = parseHash(hash)
      if (!code) return
      history.replaceState(null, "", `${location.pathname}${location.search}`)
      if (seq) openFromNote(code, seq, (c) => take.current(c, true))
      else take.current(code)
    }
    fromHash()
    window.addEventListener("hashchange", fromHash)
    return () => window.removeEventListener("hashchange", fromHash)
  }, [ready])
  useEffect(() => {
    const b = bridge()
    if (!b || !ready) return
    const pick = () =>
      void b
        .getDeepLink()
        .then((url) => {
          if (!url) return
          const at = openAt(url)
          if (at)
            return openTarget(
              at,
              allMembers().map((m) => m.code)
            ).then((target) => openHere(target, (c) => take.current(c, true)))
          const code = joinCodeFromLink(url)
          if (!code) return
          const seq = messageOfLink(url)
          if (seq) openFromNote(code, seq, (c) => take.current(c, true))
          else take.current(code)
        })
        .catch(() => {})
    pick()
    return b.onDeepLink(pick)
  }, [ready])
}

export function LiveDuties({ open, view, go }: { open: string | null; view: View; go: (g: Go) => void }) {
  const { person, channels } = useSecrets()
  const gate = useGithubGate()
  useOpenLinks(go, !!person && gate !== "needed" && gate !== "unknown")
  const restored = useRef(false)
  useEffect(() => {
    if (restored.current || !person || !channels.length) return
    restored.current = true
    if (open) return
    const last = reopenable(
      lastChannel(),
      channels.flatMap((c) => (c.code && c.access && !c.relay ? [{ code: c.code, state: "member" }] : []))
    )
    if (last) go({ to: "channel", code: last })
  }, [person, channels, open, go])
  const member = useMemo(() => (open && channels ? loadMember(open) : null), [open, channels])
  const pending = useMemo(() => (open && channels && !member ? loadPending(open) : null), [open, channels, member])
  useEffect(() => {
    if (member) rememberChannel(member.code)
  }, [member])
  const homes = person ? (
    <Suspense fallback={null}>
      <HomeMembers except={member && !member.relay ? member.code : null} />
    </Suspense>
  ) : null
  if (member && !member.relay)
    return (
      <>
        {homes}
        <OpenMember key={member.code} member={member} view={view} />
      </>
    )
  if (pending)
    return (
      <>
        {homes}
        <OpenPending key={pending.code} pending={pending} />
      </>
    )
  if (!open && person) return homes
  return null
}
