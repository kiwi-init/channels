import type { JoinRequest, Member } from "@kiwi/core/membership.ts"
import { deniedComputer } from "@kiwi/app/forgotten-computers.ts"
import { change, leadStarts, load, type LeadStart } from "~/live/lead-start"

const LEAD_PRESET = "lead"

export function noteNonce(code: string, id: string, nonce: string): void {
  change(code, (list) => list.map((s) => (s.id === id ? { ...s, nonce } : s)))
}

export function dropStart(code: string, id: string): void {
  change(code, (list) => list.filter((s) => s.id !== id))
}

export function forgetStarts(code: string): void {
  if (leadStarts.get().has(code) || load().has(code)) change(code, () => [])
}

export function startsOf(code: string): readonly LeadStart[] {
  return leadStarts.get().get(code) ?? []
}

export const liveStart = (code: string, id: string): boolean => startsOf(code).some((s) => s.id === id && !s.cancelled)

export function ownerKey(roster: readonly Pick<Member, "owner" | "pk">[]): string | null {
  return roster.find((m) => m.owner)?.pk ?? null
}

const startOf = (r: JoinRequest, starts: readonly LeadStart[]): number => starts.findIndex((s) => r.invite?.kind === "live" && !!s.nonce && s.nonce === r.invite.invite.nonce)

export function startingLead(r: JoinRequest, owner: string | null, starts: readonly LeadStart[]): boolean {
  if (!owner || r.kind !== "agent" || r.invite?.kind !== "live") return false
  const invite = r.invite.invite
  if (invite.by !== owner || invite.persona?.id !== LEAD_PRESET || startOf(r, starts) < 0) return false
  return !r.computer?.revoked && !r.computer?.forgotten && !(r.computer && deniedComputer(r.computer.person, r.computer.pk))
}

export interface LeadPass {
  admit: JoinRequest | null
  deny: JoinRequest[]
}

export function leadPass(requests: readonly JoinRequest[], owner: string | null, lead: string | null, starts: readonly LeadStart[]): LeadPass {
  const ours = requests.filter((r) => startingLead(r, owner, starts))
  const open = lead ? [] : ours.filter((r) => !starts[startOf(r, starts)]?.cancelled)
  const newest = open.reduce<JoinRequest | null>((best, r) => (!best || startOf(r, starts) > startOf(best, starts) ? r : best), null)
  return { admit: newest, deny: ours.filter((r) => r !== newest) }
}
