import { Suspense, useEffect, useMemo, useRef, useState } from "react"

import { readHarnessRow, type HarnessRow } from "@kiwi/core/harnesses.ts"
import type { Personality } from "@kiwi/core/personality.ts"
import { PRESETS } from "@kiwi/core/presets.ts"
import { useAutoApproval } from "@kiwi/app/auto-approval.ts"
import { parseHash } from "@kiwi/channel/hash.ts"
import { allMembers, loadMember, loadPending } from "@kiwi/channel/store.ts"
import { useChannelList, type ChannelRow } from "@kiwi/channel/list.ts"
import { joinCodeFromLink } from "@kiwi/app/deep-link.ts"
import { useIcons, useMemberIcons } from "@kiwi/app/icons.ts"
import { lastChannel, rememberChannel, reopenable } from "@kiwi/app/last-channel.ts"
import { isMuted } from "~/live/mute"
import { badgeTotal, markNeeds, needsNow, newsTotal, rowNews, startMarks, useMarks, useOpenNews, useTabNews } from "@kiwi/channel/news.ts"
import { useOwnPersonalities } from "@kiwi/app/personalities.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge, useSecrets, type ChannelView } from "@kiwi/secrets/secrets.ts"
import { useAccount, useEnrolling, useGithubGate, useGithubSignIn } from "~/live/account"
import { makeActions } from "~/live/actions"
import { OpenMember, type View } from "~/live/channel"
import { iconUrl } from "~/live/icon"
import { linkTaker } from "~/live/link-taker"
import { hashTarget, messageOfLink } from "~/live/links"
import { openFromNote } from "~/live/open-message"
import { harnessAsk, harnessChoices } from "~/live/harness-rows"
import { askAgain } from "~/live/paced"
import { OpenPending, pendingTitle } from "~/live/pending"
import { useWaitingJoins } from "~/live/pending-joins"
import { usePrefs } from "~/live/prefs"
import { useComputer } from "~/live/computer"
import { useDeviceLists } from "~/live/devices"
import { useGone, useHome, useOpened } from "~/live/store"
import { titleCount } from "~/kit/window-title"
import type { App, ChannelTile, HomeChannel } from "~/model"
import { useOwned } from "~/live/owned"
import { later } from "~/kit/later"
import { pairThisComputer } from "~/live/pair-computer"
import type { Go } from "~/nav"
import { keepStartingIn } from "~/v2/spawning"

const HomeMembers = later(() => import("~/live/home").then((m) => m.HomeMembers))

const OPEN_LINK = "kiwi://open/"

const STATE: Record<ChannelRow["state"], ChannelTile["state"]> = { member: "member", pending: "waiting", agents: "gone", elsewhere: "gone" }

function useTiles(rows: ChannelRow[], muted: readonly string[], home: readonly HomeChannel[]): ChannelTile[] {
  const marks = useMarks()
  const openNews = useOpenNews()
  const icons = useIcons()
  const owned = useOwned()
  const waiting = useMemo(() => new Map(home.flatMap((h) => (h.loading ? [] : [[h.code, { found: h.asks.length, whole: !h.behind }] as const]))), [home])
  const news = useMemo(
    () =>
      rows.map((r) => {
        const seen = rowNews(r, marks, openNews)
        const live = seen.open ? undefined : waiting.get(r.code)
        const n = live === undefined ? seen : { ...seen, needs: needsNow(r.room, live.found, live.whole) }
        return isMuted(muted, r.code) ? { ...n, fresh: false, count: n.mentions, muted: true } : n
      }),
    [rows, marks, openNews, muted, waiting]
  )
  useEffect(() => startMarks(rows), [rows])
  useEffect(() => {
    for (const r of rows) {
      const live = waiting.get(r.code)
      if (live !== undefined) markNeeds(r.room, needsNow(r.room, live.found, live.whole))
    }
  }, [rows, waiting, marks])
  const total = newsTotal(news)
  useTabNews(total, badgeTotal(news))
  useEffect(() => titleCount(total), [total])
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
          unread: n ? (n.open ? n.count : n.fresh ? "some" : 0) : 0,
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

async function devHarnesses(): Promise<HarnessRow[]> {
  const r = await fetch("/__kiwi/harnesses")
  const rows: unknown = r.ok ? await r.json() : []
  return Array.isArray(rows) ? rows.flatMap((x) => readHarnessRow(x) ?? []) : []
}

function useHarnesses(): App["harnesses"] {
  const [rows, setRows] = useState<HarnessRow[]>([])
  useEffect(() => {
    const b = bridge()
    if (!b && !import.meta.env.DEV) return
    let live = true
    const asking = askAgain(harnessAsk(b ? () => b.harnesses() : devHarnesses, (r) => void (live && setRows(r))))
    asking.load()
    window.addEventListener("focus", asking.load)
    return () => {
      live = false
      asking.stop()
      window.removeEventListener("focus", asking.load)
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
    if (person) void pairThisComputer()
  }, [person])
}

function asideOf(kept: readonly ChannelView[] | undefined): App["aside"] {
  const now = relayUrl()
  return kept?.flatMap((c) =>
    c.code ? [{ code: c.code, title: c.name ?? c.label, relay: c.relay ?? now, here: (c.relay ?? now) === now, ...(c.unanswered ? { unanswered: true as const } : {}) }] : []
  )
}

export function useLive(open: string | null): App {
  const account = useAccount()
  const rows = useChannelList()
  const prefs = usePrefs()
  const home = useHome()
  const channels = useTiles(rows, prefs.muted, home)
  const kept = useSecrets()
  useDuties(rows, kept.person?.pk)
  useWaitingJoins()
  useEffect(() => keepStartingIn(new Set(rows.map((r) => r.code))), [rows])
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
  const aside = useMemo(() => asideOf(kept.aside), [kept.aside])
  const unmade = useMemo(() => asideOf(kept.channels.filter((c) => c.unmade || c.unanswered)) ?? [], [kept.channels])
  return useMemo(
    () => ({ account, channels, home, channel, ...(gone ? { gone } : {}), ...(aside ? { aside } : {}), unmade, prefs, harnesses, personas, ownPersonalities, computer, enrolling, signIn, actions }),
    [account, channels, home, channel, gone, aside, unmade, prefs, harnesses, personas, ownPersonalities, computer, enrolling, signIn, actions]
  )
}

function useOpenLinks(go: (g: Go) => void, ready: boolean, known: boolean) {
  const [taker] = useState(() => linkTaker((code) => !!loadMember(code) || !!loadPending(code)))
  const take = useRef<(code: string, jump?: true) => void>(() => {})
  const reading = useRef(Promise.resolve())
  useEffect(() => {
    take.current = (code: string, jump?: true) => taker.take(go, code, jump)
  }, [go, taker])
  useEffect(() => taker.know(go, known), [go, taker, known])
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
    let listening = true
    const open = async (url: string) => {
      if (url.trim().startsWith(OPEN_LINK)) {
        const { openLinkHere } = await import("~/live/open-link")
        return openLinkHere(
          url,
          allMembers().map((x) => x.code),
          (c) => take.current(c, true)
        )
      }
      const code = joinCodeFromLink(url)
      if (!code) return
      const seq = messageOfLink(url)
      if (seq) openFromNote(code, seq, (c) => take.current(c, true))
      else take.current(code)
    }
    const pick = () => {
      reading.current = reading.current
        .then(async () => {
          while (listening) {
            const url = await b.getDeepLink()
            if (!url) return
            await open(url).catch(() => {})
          }
        })
        .catch(() => {})
    }
    const unlisten = b.onDeepLink(pick)
    pick()
    return () => {
      listening = false
      unlisten()
    }
  }, [ready])
}

export function LiveDuties({ open, view, go }: { open: string | null; view: View; go: (g: Go) => void }) {
  const { person, channels } = useSecrets()
  const gate = useGithubGate()
  useOpenLinks(go, !!person && gate !== "needed", !!person && (gate === "off" || gate === "signed-in"))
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
