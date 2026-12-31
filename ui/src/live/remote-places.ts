import "~/i18n/en/spawn"
import type { AgentStart, AgentStopped } from "@kiwi/core/agent-start.ts"
import type { RemoteFolders, RemoteHere, RemoteRefusal } from "@kiwi/core/remote-start.ts"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"

import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { harnessChoices } from "~/live/harness-rows"
import type { RemoteLook } from "~/model"

type Remote = Pick<KiwiBridge, "remoteHere" | "placesOn" | "foldersOn" | "startAgentOn" | "stopAgentOn">
type Answer<T> = { ok: true; value: T } | { ok: false; detail: string; why?: string }

function need(): Remote {
  const b = bridge()
  if (!b) throw new Error(t("v2.start.desktop.only"))
  if (typeof b.startAgentOn !== "function") throw new Error(t("v2.start.needs.update"))
  return b
}

const WHY: Record<RemoteRefusal | "not-registered" | "busy" | "no-answer", Key> = {
  off: "v2.there.why.off",
  folder: "v2.there.why.folder",
  taken: "v2.there.why.taken",
  invite: "v2.there.why.invite",
  harness: "v2.there.why.harness",
  unknown: "v2.there.why.unknown",
  stale: "v2.there.why.stale",
  "bad-args": "v2.there.why.update",
  "unknown-verb": "v2.there.why.update",
  failed: "v2.there.why.failed",
  newer: "v2.there.why.newer",
  reused: "v2.there.why.taken",
  "not-allowed": "v2.there.why.not.allowed",
  "not-registered": "v2.there.why.no.answer",
  "no-answer": "v2.there.why.no.answer",
  busy: "v2.there.why.busy",
}

function thereWhy(got: { detail: string; why?: string }): string {
  const key = got.why && got.why in WHY ? WHY[got.why as keyof typeof WHY] : undefined
  return key ? t(key) : got.detail
}

function told<T>(got: Answer<T>): T {
  if (!got.ok) throw new Error(thereWhy(got))
  return got.value
}

export async function placesOn(id: string): Promise<RemoteLook> {
  const p = told(await need().placesOn(id))
  return { on: p.on, home: p.home, recent: p.recent, harnesses: harnessChoices(p.harnesses) }
}

export const foldersOn = async (id: string, folder: string): Promise<RemoteFolders> => told(await need().foldersOn(id, folder))

export const startThere = async (id: string, start: AgentStart): Promise<{ handle: string }> => told(await need().startAgentOn(id, start))

export const stopThere = async (id: string, code: string, handle: string): Promise<AgentStopped> => told(await need().stopAgentOn(id, { code, handle }))

export const remoteHere = (on?: boolean): Promise<RemoteHere> => need().remoteHere(on)

export interface Place {
  folder: string
  on?: string
}

const placeKey = (code: string): string => `kiwi:v2:place:${code}`
const atKey = (code: string, handle: string): string => `kiwi:v2:agent-at:${code}/${handle}`

export function placeOf(code: string): Place | null {
  try {
    const x = JSON.parse(localStorage.getItem(placeKey(code)) ?? "null") as Partial<Place> | null
    if (typeof x?.folder !== "string" || !x.folder) return null
    return { folder: x.folder, ...(typeof x.on === "string" ? { on: x.on } : {}) }
  } catch {
    // Storage off or unreadable: agents start in the last folder picked on this computer.
    return null
  }
}

export function notePlace(code: string, place: Place): void {
  try {
    localStorage.setItem(placeKey(code), JSON.stringify(place))
  } catch {
    // Storage off or full: the next agent starts in the last folder picked on this computer.
  }
}

export function noteAgentAt(code: string, handle: string, id: string): void {
  try {
    localStorage.setItem(atKey(code, handle), id)
  } catch {
    // Storage off or full: this agent can only be stopped on its own computer.
  }
}

export function forgetAgentAt(code: string, handle: string): void {
  try {
    localStorage.removeItem(atKey(code, handle))
  } catch {
    // Storage off: nothing was noted there either.
  }
}

export function agentAt(code: string, handle: string): string | null {
  try {
    return localStorage.getItem(atKey(code, handle))
  } catch {
    // Storage off: nothing says where it runs, so only this computer is asked.
    return null
  }
}
