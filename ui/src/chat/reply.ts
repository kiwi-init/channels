import { createContext, useContext, useMemo } from "react"

import { chooseReply, returnedIn, useReplyIn } from "~/chat/drafts"
import { motionOk } from "~/kit/motion"
import { localSeq } from "~/live/lead-turns"
import type { Actions, Message, Where } from "~/model"
import { sameWhere } from "~/nav"

export type Target = Pick<Message, "seq" | "local"> & { from?: string }

export type Quoting = { kind: "message"; to: Target; excerpt: string | null } | { kind: "task"; task: number; excerpt: string }

export interface Replying {
  quoting: Quoting | null
  set: (quoting: Quoting | null) => void
}

export const replyTo = ({ seq, from, local }: Target, excerpt: string | null = null): Quoting => ({
  kind: "message",
  to: { seq, ...(from === undefined ? {} : { from }), ...(local ? { local } : {}) },
  excerpt,
})

export type Resolved = { state: "here"; m: Message } | { state: "deleted" | "elsewhere" | "unloaded" }

export function resolved(messages: readonly Message[], seq: number, where: Where): Resolved {
  const m = messages.find((x) => x.seq === seq)
  if (!m) return { state: "unloaded" }
  if (!sameWhere(m.where, where)) return { state: "elsewhere" }
  return m.deleted ? { state: "deleted" } : { state: "here", m }
}

export function replyByNumber(messages: readonly Message[], seq: number, where: Where): Quoting | null {
  const at = resolved(messages, seq, where)
  return at.state === "elsewhere" ? null : replyTo(at.state === "here" ? at.m : { seq })
}

export function savedReply(key: string): Quoting | null {
  const { replyTo: seq, replyId: id, replyFrom: from } = returnedIn(key) ?? {}
  if (seq !== undefined) return replyTo({ seq, ...(from === undefined ? {} : { from }) })
  return id === undefined || from === undefined ? null : replyTo({ seq: localSeq({ id, from }), from, local: { id, copy: { state: "waiting" } } })
}

export const numberNow = (code: string, { seq, from, local }: Target, numberOf: Actions["numberOf"]): number => (local && from !== undefined ? (numberOf?.(code, { id: local.id, from }) ?? seq) : seq)

export function authorShown(at: Resolved, to: Target): string | undefined {
  if (at.state === "here") return at.m.from
  return at.state === "unloaded" ? to.from : undefined
}

const met = new WeakSet<object>()

export function justChosen(chosen: object | null): boolean {
  if (!chosen || met.has(chosen)) return false
  met.add(chosen)
  return true
}

export const ReplyContext = createContext<Replying | null>(null)

export const useReplying = (): Replying | null => useContext(ReplyContext)

export function useReplies(key: string): Replying {
  const quoting = useReplyIn(key)
  return useMemo(() => ({ quoting, set: (next) => chooseReply(key, next) }), [quoting, key])
}

export function jumpTo(root: HTMLElement | null, seq: number, motion: "glide" | "instant" = "glide"): boolean {
  const el = root?.querySelector<HTMLElement>(`[data-seq="${seq}"]`)
  if (!el) return false
  const glide = motion === "glide" && motionOk()
  el.scrollIntoView({ block: "center", behavior: glide ? "smooth" : "auto" })
  flash(el)
  return true
}

export function flash(el: HTMLElement): void {
  el.classList.remove("is-flash")
  void el.offsetWidth
  el.classList.add("is-flash")
  el.addEventListener("animationend", () => el.classList.remove("is-flash"), { once: true })
}

export { preview } from "~/chat/preview"
