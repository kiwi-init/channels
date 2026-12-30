import { useEffect, useMemo, useState, useSyncExternalStore } from "react"

import type { ListNote } from "@kiwi/core/list-notes.ts"
import { handleFor } from "@kiwi/core/membership.ts"
import { useUnsealedKeys } from "@kiwi/secrets/keys-at-rest.ts"
import { relayUrl } from "@kiwi/secrets/relay.ts"
import { bridge, useSecrets, type ComputerView, type DeviceNewsView, type MovedView, type PhoneView } from "@kiwi/secrets/secrets.ts"
import { useUpdate } from "@kiwi/app/update.ts"
import { clearUsage } from "~/usage/store"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { deviceNews, postDevicesNow } from "~/live/devices"
import { keepAsking, type Asking } from "~/live/keep-asking"
import { paced } from "~/live/paced"
import { endSignIn, signInTurn } from "~/live/sign-in"
import { settleLeaving } from "~/live/unsent"
import { store, type Listener } from "~/live/value"
import { stuckHere } from "~/live/update-stuck"
import { useOwnAgents } from "~/live/wakes"
import { forgetKeptWords } from "~/v2/kept-words"
import type { Account, Computer, Device, EnrollAsk, Enrolling, GithubSignIn } from "~/model"
import { version } from "../../../package.json"

export const github = store<{ login: string } | null>(null)
export const githubCode = store<{ code: string; url: string } | null>(null)
export const githubGate = store<"unknown" | "needed" | "signed-in" | "off">("unknown")
export const githubBusy = store<string | null>(null)
const relayMissed = store(false)
let gateAsking: Asking | null = null
let codeListener: (() => void) | null = null

export function listenForCodes(): void {
  const b = bridge()
  if (!b || codeListener) return
  codeListener = b.onGithubCode((c) => {
    githubCode.set(c)
    void navigator.clipboard?.writeText(c.code).catch(() => {})
    announce(t("live.account.github.code", { code: c.code }))
    void b.openExternal(c.url).catch(() => {})
  })
}

const ENROLL_POLL_MS = 20_000
const ENROLL_WAIT_MS = 2_000
const ENROLL_HIDDEN_MS = 5 * 60_000
const pageHidden = (): boolean => typeof document !== "undefined" && document.hidden
export const selfEnroll = store<Enrolling | null>(null)
export const enrollingNow = (): Enrolling | null => selfEnroll.get()

export const useEnrolling = (): Enrolling | null => useSyncExternalStore(selfEnroll.subscribe, enrollingNow)

const enrollTrouble = store<string | null>(null)

export const enrollAsk = (() => {
  let value: EnrollAsk | null = null
  const listeners = new Set<Listener>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let started = false
  const set = (next: EnrollAsk | null) => {
    if (JSON.stringify(next) === JSON.stringify(value)) return
    value = next
    for (const l of listeners) l()
  }
  let polling: Promise<void> | null = null
  const poll = async () => {
    const signIn = signInTurn()
    if (timer) clearTimeout(timer)
    timer = null
    const b = bridge()
    if (!b?.enrollPoll) {
      if (b) enrollTrouble.set(t("live.account.cant.approve"))
      return
    }
    try {
      const asks = await b.enrollPoll()
      if (signIn.over()) return
      set(asks)
      enrollTrouble.set(null)
    } catch (err) {
      // Not signed in, or the relay is unreachable: the next poll tries again, and the reason shows meanwhile. After a sign-out this one's reason is nobody's.
      if (signIn.over()) return
      set(null)
      enrollTrouble.set(err instanceof Error ? err.message : String(err))
    }
    timer = setTimeout(() => void check(), value?.stage === "waiting" ? ENROLL_WAIT_MS : pageHidden() ? ENROLL_HIDDEN_MS : ENROLL_POLL_MS)
  }
  let next: Promise<void> | null = null
  // One poll at a time. Asked again while one is out (a focus, an answer), one more follows it, so the answer is fresh,
  // instead of a second chain of polls that never stops.
  const check = (): Promise<void> => {
    if (!polling) {
      const mine = poll().finally(() => {
        if (polling === mine) polling = null
      })
      return (polling = mine)
    }
    return (next ??= polling.then(() => {
      next = null
      return check()
    }))
  }
  return {
    get: () => value,
    check,
    clear: () => {
      if (timer) clearTimeout(timer)
      timer = null
      polling = null
      next = null
      set(null)
      enrollTrouble.set(null)
      if (started) void check()
    },
    subscribe: (l: Listener) => {
      listeners.add(l)
      if (!started) {
        started = true
        window.addEventListener("focus", () => void check())
        if (typeof document !== "undefined")
          document.addEventListener("visibilitychange", () => {
            if (!document.hidden) void check()
          })
        void check()
      }
      return () => void listeners.delete(l)
    },
  }
})()

export const devices = (() => {
  let value: Device[] | null = null
  const listeners = new Set<Listener>()
  let started = false
  let asked = 0
  let shown = 0
  const load = async () => {
    const b = bridge()
    if (!b?.devices) return
    const mine = ++asked
    const signIn = signInTurn()
    try {
      const got = await b.devices()
      if (signIn.over() || mine < shown) return
      shown = mine
      value = got ? got.map((d) => ({ id: d.id, label: d.label, os: d.os, as: d.as, until: d.until, thisOne: d.thisOne, ...(d.app ? { app: d.app } : {}) })) : null
    } catch {
      // Not signed in, or the relay is unreachable: the list shows what it last showed, and focus loads it again.
      return
    }
    for (const l of listeners) l()
  }
  return {
    get: () => value,
    load,
    clear: () => {
      value = null
      for (const l of listeners) l()
    },
    subscribe: (l: Listener) => {
      listeners.add(l)
      if (!started) {
        started = true
        window.addEventListener("focus", () => void load())
        void load()
      }
      return () => void listeners.delete(l)
    },
  }
})()

function deviceNotices(news: DeviceNewsView | null): Pick<Account, "forgotten" | "forgotHere" | "listUnsent" | "startOver"> {
  if (!news) return {}
  const older = news.revokes.filter((r) => r.older).map((r) => ({ label: r.label, by: r.by, at: r.at }))
  return {
    ...(older.length ? { forgotten: older } : {}),
    ...(news.unsent ? { listUnsent: news.unsent } : {}),
    ...(news.start ? { startOver: news.start } : {}),
    ...(news.removed && !news.removed.wiped ? { forgotHere: { by: news.removed.by } } : {}),
  }
}

export function takesSignIn(gate: ReturnType<typeof githubGate.get>): Pick<Account, "githubSignIn"> {
  if (gate === "unknown") return {}
  return { githubSignIn: gate === "off" ? "no" : "yes" }
}

let typist: number | null = null

export function wordsAreOf(person: number | null): void {
  if (typist !== null && typist !== person) forgetKeptWords()
  typist = person
}

export async function refreshGithub(still: () => boolean = () => true): Promise<void> {
  const b = bridge()
  if (!b) {
    github.set(null)
    relayMissed.set(false)
    return githubGate.set("off")
  }
  listenForCodes()
  const signIn = signInTurn()
  const s = await b.githubStatus()
  if (signIn.over() || !still()) return
  github.set(s.account ? { login: s.account.login } : null)
  if (s.unreachable) return relayMissed.set(true)
  relayMissed.set(false)
  wordsAreOf(s.account?.id ?? null)
  githubGate.set(!s.signIn ? "off" : s.account ? "signed-in" : "needed")
  settleLeaving(githubGate.get() === "needed")
}

export function forgetAccount(): void {
  endSignIn()
  selfEnroll.set(null)
  devices.clear()
  deviceNews.set(null)
  enrollAsk.clear()
  clearUsage()
  postDevicesNow()
}

function signInGone(): void {
  if (githubGate.get() === "needed") return
  forgetAccount()
  forgetKeptWords()
  github.set(null)
  githubCode.set(null)
  githubBusy.set(null)
  githubGate.set("needed")
  void bridge()
    ?.signOut()
    .catch(() => {
      // The app couldn't let go of the lost sign-in: the page asks for a new one all the same, and that one replaces it.
    })
}

async function askGate(): Promise<boolean> {
  try {
    await refreshGithub()
  } catch {
    // Unreachable: what is known stays as it is, and an unknown gate is asked about again.
    relayMissed.set(true)
  }
  return githubGate.get() !== "unknown"
}

export const askGateNow = (): void => gateAsking?.now()

/** Where signing in with GitHub stands, on a relay that takes it; null on one that doesn't. */
export function useGithubSignIn(): GithubSignIn | null {
  const gate = useSyncExternalStore(githubGate.subscribe, githubGate.get)
  const linked = useSyncExternalStore(github.subscribe, github.get)
  const code = useSyncExternalStore(githubCode.subscribe, githubCode.get)
  const problem = useSyncExternalStore(githubBusy.subscribe, githubBusy.get)
  const missed = useSyncExternalStore(relayMissed.subscribe, relayMissed.get)
  useEffect(() => {
    const asking = keepAsking(askGate)
    gateAsking = asking
    asking.now()
    window.addEventListener("focus", asking.now)
    window.addEventListener("online", asking.now)
    window.addEventListener("mc:sign-in-gone", signInGone)
    return () => {
      asking.stop()
      window.removeEventListener("focus", asking.now)
      window.removeEventListener("online", asking.now)
      window.removeEventListener("mc:sign-in-gone", signInGone)
    }
  }, [])
  return useMemo((): GithubSignIn | null => {
    if (gate === "unknown") return { stage: missed ? "unreachable" : "checking" }
    if (gate === "needed") return { stage: "sign-in", code, problem }
    if (gate === "signed-in" && linked) return { stage: "signed-in", login: linked.login }
    return null
  }, [gate, linked, code, problem, missed])
}

/** Whether the app waits on GitHub sign-in (or doesn't know yet whether it does). */
export const useGithubGate = (): "unknown" | "needed" | "signed-in" | "off" => useSyncExternalStore(githubGate.subscribe, githubGate.get)

export const useGithubLogin = (): string | null => useSyncExternalStore(github.subscribe, () => github.get()?.login ?? null)

const OS: Record<string, Computer["os"]> = { macos: "mac", mac: "mac", darwin: "mac", linux: "linux", windows: "windows", win32: "windows" }

function computerOf(c: ComputerView, online: ReadonlyMap<string, boolean | null>, agents: number): Computer {
  return {
    id: c.machinePk,
    label: c.label,
    os: OS[c.os.toLowerCase()] ?? "linux",
    thisOne: !!c.own,
    online: online.get(c.machinePk) ?? !!c.own,
    agents: c.own ? agents : 0,
    lastSeen: c.at,
  }
}

const phoneOf = (p: PhoneView): Computer => ({
  id: `phone:${p.at}`,
  label: p.label,
  os: /android/i.test(p.label) ? "android" : "iphone",
  thisOne: false,
  online: false,
  agents: 0,
  lastSeen: p.at,
  ...(p.channels ? { holds: p.channels } : {}),
})

function useMachines(): ReadonlyMap<string, boolean | null> {
  const [online, setOnline] = useState<ReadonlyMap<string, boolean | null>>(new Map())
  useEffect(() => {
    const b = bridge()
    if (!b) return
    let live = true
    const load = paced(
      () => b.machines(),
      (ms) => void (live && setOnline(new Map(ms.map((m) => [m.machinePk, m.online]))))
    )
    load()
    window.addEventListener("focus", load)
    return () => {
      live = false
      window.removeEventListener("focus", load)
    }
  }, [])
  return online
}

const uiUpdate = (() => {
  let value: { version: string } | null = null
  const listeners = new Set<Listener>()
  let started = false
  const set = (next: { version: string } | null) => {
    value = next
    for (const l of listeners) l()
  }
  const start = () => {
    if (started) return
    started = true
    const b = bridge()
    if (!b?.getUiUpdate) return
    void b
      .getUiUpdate()
      .then(set)
      .catch(() => {})
    b.onUiUpdate(set)
  }
  return {
    get: () => value,
    subscribe: (l: Listener) => {
      start()
      listeners.add(l)
      return () => void listeners.delete(l)
    },
  }
})()

export const moved = (() => {
  const value = store<MovedView | null>(null)
  let started = false
  return {
    get: value.get,
    set: value.set,
    subscribe: (l: Listener) => {
      if (!started) {
        started = true
        const b = bridge()
        if (b && typeof b.movedApp === "function")
          void b
            .movedApp()
            .then(value.set)
            .catch(() => {})
      }
      return value.subscribe(l)
    },
  }
})()

const stuckSwap = (() => {
  const value = store<boolean>(false)
  let started = false
  return {
    get: value.get,
    subscribe: (l: Listener) => {
      if (!started) {
        started = true
        const b = bridge()
        if (b && typeof b.daemonStatus === "function")
          void stuckHere(b)
            .then(value.set)
            .catch(() => {})
      }
      return value.subscribe(l)
    },
  }
})()

const listNotes = (() => {
  const value = store<ListNote[] | null>(null)
  let started = false
  const load = () => {
    const b = bridge()
    if (!b || typeof b.daemonStatus !== "function") return
    void b
      .daemonStatus()
      .then((s) => {
        const got = s.kind === "running" && s.listNotes ? s.listNotes : null
        if (JSON.stringify(got) !== JSON.stringify(value.get())) value.set(got)
      })
      .catch(() => {})
  }
  return {
    get: value.get,
    subscribe: (l: Listener) => {
      if (!started) {
        started = true
        window.addEventListener("focus", load)
        load()
      }
      return value.subscribe(l)
    },
  }
})()

export function useAccount(): Account | null {
  const { person, computers, phones } = useSecrets()
  const update = useUpdate()
  const online = useMachines()
  const agents = useOwnAgents()
  const linked = useSyncExternalStore(github.subscribe, github.get)
  const code = useSyncExternalStore(githubCode.subscribe, githubCode.get)
  const gate = useSyncExternalStore(githubGate.subscribe, githubGate.get)
  const look = useSyncExternalStore(uiUpdate.subscribe, uiUpdate.get)
  const home = useSyncExternalStore(moved.subscribe, moved.get)
  const stuck = useSyncExternalStore(stuckSwap.subscribe, stuckSwap.get)
  const enroll = useSyncExternalStore(enrollAsk.subscribe, enrollAsk.get)
  const trouble = useSyncExternalStore(enrollTrouble.subscribe, enrollTrouble.get)
  const signed = useSyncExternalStore(devices.subscribe, devices.get)
  const news = useSyncExternalStore(deviceNews.subscribe, deviceNews.get)
  const notes = useSyncExternalStore(listNotes.subscribe, listNotes.get)
  const unsealed = useUnsealedKeys()
  useEffect(() => {
    if (person) void refreshGithub().catch(() => {})
  }, [person])
  return useMemo((): Account | null => {
    if (!person) return null
    return {
      name: person.name,
      handle: handleFor(person.name),
      ...(linked ? { github: linked } : {}),
      ...takesSignIn(gate),
      computers: [...computers.map((c) => computerOf(c, online, agents)), ...phones.map(phoneOf)],
      version,
      ...(update && stuck
        ? { update: { version: update.version, ready: false, state: "available" as const, blocked: true as const, stuck: true as const } }
        : update
          ? {
              update: {
                version: update.version,
                ready: update.state === "ready",
                state: update.state,
                ...(update.state === "downloading" && update.progress !== undefined ? { progress: update.progress } : {}),
                ...(update.blocked ? { blocked: true as const } : {}),
              },
            }
          : {}),
      ...(look ? { uiUpdate: look } : {}),
      ...(home ? { moved: home } : {}),
      key: person.pk.slice(0, 8),
      personPk: person.pk,
      relay: relayUrl(),
      ...(unsealed ? { keysUnsealed: true } : {}),
      ...(bridge() ? { desktop: true } : {}),
      ...(enroll ? { enrollAsk: enroll } : {}),
      ...(trouble ? { enrollError: trouble } : {}),
      ...(signed ? { devices: signed } : {}),
      ...deviceNotices(news),
      ...(notes ? { listNotes: notes } : {}),
      ...(code ? { githubCode: code } : {}),
    }
  }, [person, linked, gate, computers, phones, online, agents, update, stuck, code, look, home, notes, unsealed, enroll, trouble, signed, news])
}
