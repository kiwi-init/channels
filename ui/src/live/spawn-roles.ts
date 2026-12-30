import { useSyncExternalStore } from "react"

import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { store } from "~/live/value"

const KEY = "kiwi:v2:spawn-roles"
const KEEP = 20

type Roles = Record<string, string>

const roles = store<Roles>({})

function load(): Roles {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"))
  } catch {
    // Storage off or unreadable: this window only knows the roles it started.
    return roles.get()
  }
}

roles.set(load())

if (typeof window !== "undefined") window.addEventListener("storage", (e) => e.key === KEY && roles.set(load()))

function save(next: Roles): void {
  roles.set(next)
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
  } catch {
    // Storage off or full: this window keeps its own copy.
  }
}

function keep(key: string, role: string): void {
  const rest = Object.entries(load()).filter(([k]) => k !== key)
  save(Object.fromEntries([...rest, [key, role]].slice(-KEEP)))
}

export const noteRole = (nonce: string, role: string): void => keep(nonce, role)

const nonceOf = (r: JoinRequest): string | null => (r.invite?.kind === "live" ? r.invite.invite.nonce : null)

export function startedAs(r: JoinRequest): string | null {
  const nonce = nonceOf(r)
  return nonce ? (load()[nonce] ?? null) : null
}

function drop(key: string): void {
  const next = load()
  if (!(key in next)) return
  delete next[key]
  save(next)
}

const seatOf = (code: string, pk: string): string => `${code}:${pk}`

export function seatRole(code: string, r: JoinRequest): void {
  const nonce = nonceOf(r)
  const role = startedAs(r)
  if (!nonce || !role) return
  keep(seatOf(code, r.pk), role)
  drop(nonce)
}

export interface DueRole {
  name: string
  pk: string
  role: string
}

type Seated = Pick<Member, "active" | "unverified" | "pk" | "name">

const dueIn = (held: Roles, code: string, roster: readonly Seated[]): DueRole[] =>
  roster.flatMap((m) => {
    const role = m.active && !m.unverified ? held[seatOf(code, m.pk)] : undefined
    return role ? [{ name: m.name, pk: m.pk, role }] : []
  })

export const rolesDue = (code: string, roster: readonly Seated[]): DueRole[] => dueIn(load(), code, roster)

export const useRolesDue = (code: string, roster: readonly Seated[]): boolean => dueIn(useSyncExternalStore(roles.subscribe, roles.get, roles.get), code, roster).length > 0

export const roleSettled = (code: string, pk: string): void => drop(seatOf(code, pk))
