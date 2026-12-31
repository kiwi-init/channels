import "~/i18n/en/live-later"
import type { KeepView } from "../../../desktop/src/bridge.ts"
import { bridge, secrets } from "@kiwi/secrets/secrets.ts"
import { launchedBy } from "@kiwi/app/forgotten-computers.ts"
import { linkOf } from "@kiwi/channel/channel-ops.ts"
import { allMembers } from "@kiwi/channel/store.ts"
import { t } from "~/i18n/i18n"
import { Plain } from "~/kit/failed"
import { announce } from "~/kit/toasts"
import { devices, enrollAsk, forgetAccount, github, githubBusy, githubCode, githubGate, listenForCodes, moved, refreshGithub, selfEnroll, wordsAreOf } from "~/live/account"
import { postDevicesNow } from "~/live/devices"
import { endSignIn, signInTurn } from "~/live/sign-in"
import { downloadAndRestart } from "~/live/update"
import { stuckHere } from "~/live/update-stuck"
import { forgetUnsent, leaveUnsent } from "~/live/unsent"
import { forgetKeptWords } from "~/v2/kept-words"
import type { KeptAgent, LaunchedAgent } from "~/model"

const ENROLLING_MS = 2_000

let enrollTimer: ReturnType<typeof setTimeout> | null = null
let enrollTurn = 0
let enrollRun: { done: (d: EnrollDone) => void } | null = null

export type EnrollDone = { person: { name: string }; channels: { label: string; code: string }[] }

const enrollBridge = () => {
  const b = bridge()
  if (!b?.enrollBegin) throw new Error(t("live.account.enroll.desktop"))
  return b
}

export async function enrollBegin(toSignIn: () => Promise<unknown>, done: (d: EnrollDone) => void): Promise<void> {
  const b = enrollBridge()
  const signIn = signInTurn()
  const turn = ++enrollTurn
  const over = () => signIn.over() || turn !== enrollTurn
  try {
    await toSignIn()
    if (over()) return
    await b.enrollBegin()
  } catch (err) {
    // Cancelled or signed out meanwhile: nobody waits for this request any more.
    if (over()) return
    throw err
  }
  if (over()) return
  if (enrollTimer) clearTimeout(enrollTimer)
  const mine = { done }
  enrollRun = mine
  const ended = () => signIn.over() || enrollRun !== mine
  selfEnroll.set({ stage: "asking" })
  const tick = async () => {
    enrollTimer = null
    if (ended()) return
    let next: Awaited<ReturnType<typeof b.enrollStatus>>
    try {
      next = await b.enrollStatus()
    } catch (err) {
      if (ended()) return
      enrollRun = null
      selfEnroll.set(null)
      announce(t("live.account.enroll.failed", { why: err instanceof Error ? err.message : String(err) }), "error")
      return
    }
    if (ended()) return
    if (!next || next.stage === "gone" || next.stage === "done") {
      enrollRun = null
      selfEnroll.set(null)
      if (next?.stage === "gone") announce(t("live.account.enroll.gone"), "error")
      if (next?.stage === "done") done(next)
      return
    }
    if (JSON.stringify(selfEnroll.get()) !== JSON.stringify(next)) selfEnroll.set(next)
    if (next.stage === "check") return
    enrollTimer = setTimeout(() => void tick(), ENROLLING_MS)
  }
  enrollTimer = setTimeout(() => void tick(), ENROLLING_MS)
}

export async function enrollKeep(): Promise<void> {
  const mine = enrollRun
  if (selfEnroll.get()?.stage !== "check" || !mine) return
  enrollRun = null
  selfEnroll.set(null)
  const signIn = signInTurn()
  const kept = await enrollBridge().enrollKeep()
  if (!signIn.over()) mine.done(kept)
}

export async function enrollCancel(): Promise<void> {
  enrollTurn++
  if (enrollTimer) clearTimeout(enrollTimer)
  enrollTimer = null
  enrollRun = null
  selfEnroll.set(null)
  await enrollBridge().enrollCancel()
}

export async function launchedFrom(ids: readonly string[]): Promise<LaunchedAgent[]> {
  const person = secrets().person?.pk
  if (!person) return []
  const rosters = await Promise.all(
    allMembers().map(async (m) => {
      const roster = await linkOf(m)
        .members()
        .catch(() => [])
      return launchedBy(roster, ids, person).map((a) => ({ ...a, code: m.code }))
    })
  )
  return rosters.flat()
}

export async function forgetDevice(ids: readonly string[], keep: readonly KeptAgent[] = []): Promise<void> {
  const b = bridge()
  if (!b?.forgetDevice) throw new Error(t("live.account.forget.needs.update"))
  if (keep.length) {
    if (!b.keepAgents) throw new Error(t("live.account.keep.needs.update"))
    const { keepAgents } = await import("@kiwi/app/device-lists.ts")
    const proofs: { code: string; got: KeepView }[] = []
    for (const code of new Set(keep.map((k) => k.code))) {
      const got = await b.keepAgents(
        code,
        keep.filter((k) => k.code === code).map(({ pk, from }) => ({ pk, from }))
      )
      if (!got) throw new Error(t("live.account.not.a.device"))
      proofs.push({ code, got })
    }
    for (const { code, got } of proofs) keepAgents(code, got.links, got.keep)
  }
  for (const id of ids) await b.forgetDevice(id)
  await devices.load()
  postDevicesNow()
}

export async function renewDevice(...ids: string[]): Promise<void> {
  const b = bridge()
  if (!b?.renewDevice) throw new Error(t("live.account.renew.needs.update"))
  for (const id of ids) await b.renewDevice(id)
  await devices.load()
  postDevicesNow()
}

export async function startOver(): Promise<void> {
  const b = bridge()
  if (!b?.startOver) throw new Error(t("live.account.start.needs.update"))
  await b.startOver()
  postDevicesNow()
}

export async function cancelStartOver(id: string): Promise<void> {
  const b = bridge()
  if (!b?.cancelStartOver) throw new Error(t("live.account.start.needs.update"))
  await b.cancelStartOver(id)
  postDevicesNow()
  announce(t("live.account.start.cancelled"))
}

const enrolling = () => {
  const b = bridge()
  if (!b?.enrollPoll) throw new Error(t("live.account.approve.needs.update"))
  return b
}

export async function enrollAnswer(id: string): Promise<void> {
  await enrolling().enrollAnswer(id)
  await enrollAsk.check()
}

export async function enrollConfirm(id: string, digits: string): Promise<{ ok: true } | { ok: false; left: number }> {
  const r = await enrolling().enrollConfirm(id, digits)
  if (r.ok) {
    announce(t("live.account.device.added", { label: r.label }))
    await devices.load()
  } else if (r.left === 0) announce(t("live.account.digits.mismatch"), "error")
  await enrollAsk.check()
  return r.ok ? { ok: true } : { ok: false, left: r.left }
}

export async function enrollDeny(id: string): Promise<void> {
  await enrolling().enrollDeny(id)
  await enrollAsk.check()
}

interface Turn {
  dropped: boolean
}
let latest: Turn = { dropped: true }

async function stopGithub(): Promise<Turn> {
  const mine: Turn = { dropped: true }
  latest = mine
  githubCode.set(null)
  githubBusy.set(null)
  const b = bridge()
  if (b && typeof b.githubCancel === "function") await b.githubCancel()
  if (latest === mine) githubCode.set(null)
  return mine
}

async function showWhatIsLinked(turn: Turn): Promise<void> {
  try {
    await refreshGithub(() => latest === turn)
  } catch {
    // The app didn't say: the page keeps what it showed, and the next look at the account asks again.
  }
}

export async function dropGithubCode(): Promise<void> {
  await showWhatIsLinked(await stopGithub())
}

export async function linkGithub(): Promise<void> {
  const b = bridge()
  if (!b) throw new Error(t("live.account.github.desktop"))
  listenForCodes()
  githubBusy.set(null)
  const mine: Turn = { dropped: false }
  latest = mine
  try {
    const s = await b.githubLink()
    if (latest !== mine) {
      if (latest.dropped) await showWhatIsLinked(latest)
      return
    }
    wordsAreOf(s.account?.id ?? null)
    github.set(s.account ? { login: s.account.login } : null)
    if (s.signIn) githubGate.set(s.account ? "signed-in" : "needed")
    if (s.account) announce(t("live.account.github.signed.in", { login: s.account.login }))
  } catch (err) {
    if (latest !== mine) return
    githubBusy.set(err instanceof Error ? err.message : String(err))
    throw err
  } finally {
    if (latest === mine) githubCode.set(null)
  }
}

export async function unlinkGithub(): Promise<void> {
  const b = bridge()
  if (!b) throw new Error(t("live.account.github.desktop"))
  await stopGithub()
  endSignIn()
  const s = await b.githubUnlink()
  forgetAccount()
  wordsAreOf(s.account?.id ?? null)
  github.set(s.account ? { login: s.account.login } : null)
  if (s.signIn || githubGate.get() === "signed-in") githubGate.set(s.account ? "signed-in" : "needed")
}

export async function dismissMoved(): Promise<void> {
  moved.set(null)
  const b = bridge()
  if (b && typeof b.dismissMovedApp === "function") await b.dismissMovedApp()
}

export async function setRelay(url: string): Promise<void> {
  const b = bridge()
  if (!b) throw new Plain(t("live.account.relay.desktop"))
  try {
    await b.setRelayUrl(url.trim())
  } catch (err) {
    // The app's own refusal of the address is said in words; anything else keeps its raw text for Details.
    if (/isn't a relay URL/i.test(err instanceof Error ? err.message : String(err))) throw new Plain(t("live.account.relay.not.url"))
    throw err
  }
}

export async function installUpdate(): Promise<void> {
  const b = bridge()
  if (!b) throw new Error(t("live.account.updates.desktop"))
  await downloadAndRestart(b, announce, () => stuckHere(b))
}

export async function applyUi(): Promise<void> {
  const b = bridge()
  if (!b) throw new Error(t("live.account.new.look.desktop"))
  await b.applyUi()
}

export async function signOut(): Promise<void> {
  const b = bridge()
  if (!b) throw new Error(t("live.account.sign.in.desktop"))
  const turn = await stopGithub()
  endSignIn()
  const stay = leaveUnsent()
  try {
    await b.signOut()
  } catch (err) {
    // Still signed in: what waits to go out stays.
    stay()
    throw err
  }
  if (latest === turn) {
    github.set(null)
    if (githubGate.get() === "signed-in") githubGate.set("needed")
  }
  forgetAccount()
  forgetKeptWords()
  void forgetUnsent()
  announce(t("live.account.signed.out"))
  await showWhatIsLinked(turn)
}
