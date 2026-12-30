import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { LeadTurn, TurnAnswer, TurnAsk, TurnCode, TurnCopy, TurnReach, TurnSend } from "@kiwi/core/lead-turns.ts"
import { bridge, type KiwiBridge } from "@kiwi/secrets/secrets.ts"

import { boxOf } from "~/chat/box-key"
import { t } from "~/i18n/i18n"
import { nextUnsentKey } from "~/live/unsent"
import type { LocalCopy, Message, Person, SendExtras, Upload, Where } from "~/model"
import { v2Wanted } from "~/v2/flag"
import { wrote } from "~/words"

const REACH_MS = 15_000
const LIVE_MS = 1_000
const REST_MS = 3_000
const LANDS_MS = 60_000
const UNKNOWN_MS = 10_000

type LeadBridge = Pick<KiwiBridge, "leadReach" | "leadSend" | "leadTurns" | "leadWithdraw">

export interface Said {
  id: string
  from: string
  seq: number
}

const keys = new Map<string, number>()
const ids = new Map<number, string>()

export function localSeq(id: string, key?: number): number {
  const had = keys.get(id)
  if (had !== undefined && key === undefined) return -had
  const next = key ?? nextUnsentKey()
  keys.set(id, next)
  ids.set(next, id)
  return -next
}

const localId = (seq: number): string | undefined => ids.get(-seq)

export const turnImages = (code: string, id: string): string => `${boxOf(code)}turn:${id}`

export interface Aimed {
  seq?: number
  id?: string
}

export function aimedAt(seq: number, messages: readonly Said[], turns: readonly LeadTurn[]): Aimed {
  if (seq > 0) return { seq }
  const id = localId(seq)
  return id ? aimedById(id, messages, turns) : {}
}

const copyIn = (turns: readonly LeadTurn[], id: string): TurnCopy | undefined => turns.flatMap((x) => (x.id === id ? [x.copy] : x.reply?.id === id ? [x.reply.copy] : []))[0]

function aimedById(id: string, messages: readonly Said[], turns: readonly LeadTurn[]): Aimed {
  const landed = messages.find((m) => m.id === id)
  if (landed) return { seq: landed.seq }
  const copy = copyIn(turns, id)
  return copy?.state === "published" ? { seq: copy.seq } : { id }
}

export function aimed(opts: SendExtras, messages: readonly Said[], turns: readonly LeadTurn[]): SendExtras {
  const { replyTo, replyId, inThread, ...others } = opts
  const rest = inThread === undefined || inThread < 0 ? others : { ...others, inThread }
  const at = replyTo !== undefined ? aimedAt(replyTo, messages, turns) : replyId !== undefined ? aimedById(replyId, messages, turns) : {}
  return { ...rest, ...(at.seq === undefined ? {} : { replyTo: at.seq }), ...(at.id === undefined ? {} : { replyId: at.id }) }
}

export class Landing<M extends Said> {
  messages: readonly M[] = []
  private turns: readonly LeadTurn[] = []
  private readonly waiting = new Set<{ look: () => void; stop: () => void }>()

  saw(messages: readonly M[], turns: readonly LeadTurn[]): void {
    this.messages = messages
    this.turns = turns
    for (const { look } of [...this.waiting]) look()
  }

  numberOf(id: string): Promise<number | undefined> {
    const since = Date.now()
    return new Promise((resolve, reject) => {
      const timers: ReturnType<typeof setTimeout>[] = []
      const over = () => {
        this.waiting.delete(waiter)
        timers.forEach(clearTimeout)
      }
      const look = () => {
        const { seq } = aimedById(id, this.messages, this.turns)
        const copy = copyIn(this.turns, id)?.state
        const wait = copy === "refused" || copy === "none" ? 0 : copy === "waiting" ? LANDS_MS : UNKNOWN_MS
        if (seq === undefined && Date.now() - since < wait) return
        over()
        resolve(seq)
      }
      const stop = () => {
        over()
        reject(new Error(t("chat.message.not.sent")))
      }
      const waiter = { look, stop }
      this.waiting.add(waiter)
      for (const ms of [UNKNOWN_MS, LANDS_MS]) timers.push(setTimeout(look, ms))
      look()
    })
  }

  stop(): void {
    for (const { stop } of [...this.waiting]) stop()
  }
}

export interface Outgoing {
  to?: string[]
  re?: number[]
  reIds?: string[]
  images?: readonly Upload[]
}

export function takesDirect(reach: TurnReach | null, lead: string | undefined, where: Where, out: Outgoing, extras: Pick<SendExtras, "block" | "media" | "side">): boolean {
  if (!reach?.takes || !lead) return false
  if (where.kind !== "room" || where.room !== "general") return false
  if (extras.block || extras.media || extras.side) return false
  if (out.to?.length && !out.to.includes(lead)) return false
  return !out.images?.length || reach.images
}

export const reachableHere = (people: Person[], name: string | null | undefined): Person[] =>
  name ? people.map((p) => (p.name === name && p.presence === "offline" ? { ...p, presence: "online" } : p)) : people

const copyOf = (copy: TurnCopy): LocalCopy => (copy.state === "none" || copy.state === "published" ? { state: "published" } : { state: copy.state, ...(copy.why ? { why: copy.why } : {}) })

const moved = new WeakMap<Message, Message>()

function earlier(m: Message, at: number): Message {
  if (at === m.at) return m
  const had = moved.get(m)
  if (had?.at === at) return had
  const next = { ...m, at }
  moved.set(m, next)
  return next
}

export function withTurns(
  rows: Message[],
  messages: readonly Said[],
  turns: readonly LeadTurn[],
  who: { me: string; lead: string | undefined },
  picturesOf: (id: string) => readonly Upload[] = () => []
): Message[] {
  if (!turns.length) return rows
  const { me, lead } = who
  const saidAt = new Map<string, { from: string; at: number }>()
  for (const x of turns) {
    saidAt.set(x.id, { from: me, at: x.at })
    if (x.reply && lead) saidAt.set(x.reply.id, { from: lead, at: x.reply.at })
  }
  const landed = new Map<string, number>()
  const early = new Map<number, number>()
  for (const m of messages) {
    const said = saidAt.get(m.id)
    if (said?.from !== m.from) continue
    landed.set(m.id, m.seq)
    early.set(m.seq, said.at)
  }
  const head = messages.at(-1)?.seq ?? 0
  const absent = (id: string, copy: TurnCopy): boolean => !landed.has(id) && !(copy.state === "published" && copy.seq <= head)
  const locals = new Map<number, Message>()
  const root = (id: string | undefined): { inThread?: number } => {
    if (!id) return {}
    const seq = landed.get(id) ?? (locals.has(localSeq(id)) ? localSeq(id) : undefined)
    return seq === undefined ? {} : { inThread: seq }
  }
  for (const x of turns) {
    if (x.session !== "withdrawn" && absent(x.id, x.copy)) {
      const images = picturesOf(x.id)
      const re = x.payload.re?.[0]
      const seq = localSeq(x.id)
      locals.set(seq, {
        seq,
        from: me,
        at: x.at,
        text: wrote(x.payload.body),
        where: { kind: "room", room: "general" },
        local: { id: x.id, copy: copyOf(x.copy), mine: true, ...(x.session === "waiting" ? { held: true as const } : {}), ...(x.session === "failed" ? { unheard: x.why ?? "" } : {}) },
        ...(re === undefined ? root(x.payload.reIds?.[0]) : { inThread: re }),
        ...(images.length ? { images: images.map((i) => ({ url: `data:${i.mime};base64,${i.data}`, width: 0, height: 0, alt: i.name })) } : {}),
      })
    }
    const reply = x.reply
    if (!reply || !lead || !absent(reply.id, reply.copy)) continue
    const seq = localSeq(reply.id)
    if (locals.has(seq)) continue
    locals.set(seq, {
      seq,
      from: lead,
      at: reply.at,
      text: wrote(reply.body),
      where: { kind: "room", room: "general" },
      local: { id: reply.id, copy: copyOf(reply.copy) },
      ...root(reply.answers[0] ?? x.id),
    })
  }
  let last = 0
  const out: Message[] = []
  for (const m of rows) {
    if (locals.has(m.seq)) continue
    const said = early.get(m.seq)
    const row = said !== undefined && said < m.at ? earlier(m, Math.min(m.at, Math.max(last, said))) : m
    last = Math.max(last, row.at)
    out.push(row)
  }
  for (const m of [...locals.values()].sort((a, b) => a.at - b.at)) {
    let i = out.length
    while (i > 0 && out[i - 1]!.at > m.at) i--
    out.splice(i, 0, m)
  }
  return out
}

export type Submitted = "taken" | "unsure" | { refused: TurnCode | null; why: string }

export async function submit(b: Pick<KiwiBridge, "leadSend">, send: TurnSend): Promise<{ sent: Submitted; turn?: LeadTurn }> {
  for (const wait of [0, 500, 1_500]) {
    if (wait) await new Promise((r) => setTimeout(r, wait))
    try {
      const got = await b.leadSend(send)
      if ("turn" in got) return { sent: "taken", turn: got.turn }
      return { sent: got.refused === "id_reused" ? "taken" : got }
    } catch {
      // No answer means it may have been taken: the same ID goes again, and never the usual way.
    }
  }
  return { sent: "unsure" }
}

const busy = (x: LeadTurn): boolean => x.session === "waiting" || x.session === "given" || x.copy.state === "waiting" || x.reply?.copy.state === "waiting"

const put = (turns: readonly LeadTurn[], turn: LeadTurn): LeadTurn[] => (turns.some((x) => x.id === turn.id) ? turns.map((x) => (x.id === turn.id ? turn : x)) : [...turns, turn])

const EVERY_DAY: ReadonlySet<TurnCode | null> = new Set<TurnCode | null>(["not_hosted", "not_lead", "not_local", null])

export interface LeadLine {
  turns: readonly LeadTurn[]
  reach: TurnReach | null
  detour: { code: TurnCode | null; why: string } | null
  reachNow: () => Promise<TurnReach | null>
  send: (send: Omit<TurnSend, keyof TurnAsk>) => Promise<Submitted>
  withdraw: (turn: LeadTurn) => Promise<TurnAnswer>
}

const NO_TURNS: readonly LeadTurn[] = []

function leadBridge(): LeadBridge | null {
  const b = bridge()
  return b && typeof b.leadSend === "function" && typeof b.leadTurns === "function" ? b : null
}

export function useLeadLine(room: string, agent: string | undefined, agentPk: string | undefined, on?: string): LeadLine {
  const ask = useMemo((): TurnAsk | null => (agent && agentPk && leadBridge() && v2Wanted() ? { room, agent, agentPk, ...(on ? { on } : {}) } : null), [room, agent, agentPk, on])
  const [read, setRead] = useState<{ ask: TurnAsk; reach: TurnReach | null; turns: readonly LeadTurn[] } | null>(null)
  const [detour, setDetour] = useState<{ ask: TurnAsk; code: TurnCode | null; why: string } | null>(null)
  const look = useRef<() => void>(() => {})
  const here = read && read.ask === ask ? read : null
  const reach = here?.reach ?? null
  const turns = here?.turns ?? NO_TURNS

  const change = useCallback((to: TurnAsk, next: { reach?: TurnReach | null; turns?: (was: readonly LeadTurn[]) => readonly LeadTurn[] }) => {
    setRead((was) => {
      const now = was?.ask === to ? was : { ask: to, reach: null, turns: NO_TURNS }
      return { ask: to, reach: next.reach === undefined ? now.reach : next.reach, turns: next.turns ? next.turns(now.turns) : now.turns }
    })
  }, [])

  useEffect(() => {
    const b = leadBridge()
    if (!ask || !b) return
    let live = true
    let seen: string | undefined
    let reachedAt = 0
    let wait = REST_MS
    let round = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = async () => {
      clearTimeout(timer)
      const mine = ++round
      if (document.hidden) return
      try {
        if (Date.now() - reachedAt >= REACH_MS) {
          const got = await b.leadReach(ask)
          if (!live) return
          reachedAt = Date.now()
          change(ask, { reach: got })
        }
        const got = await b.leadTurns(ask, seen)
        if (!live || mine !== round) return
        if ("refused" in got) wait = REACH_MS
        else if (got.same !== true) {
          seen = got.seen ?? undefined
          wait = got.turns.some(busy) ? LIVE_MS : REST_MS
          change(ask, { turns: () => got.turns })
        }
      } catch {
        // The daemon is restarting or busy: what was read stays, and the next look asks again.
        wait = REST_MS
      }
      if (!live || mine !== round) return
      clearTimeout(timer)
      timer = setTimeout(() => void run(), wait)
    }
    look.current = () => {
      seen = undefined
      void run()
    }
    const back = () => {
      if (!document.hidden) void run()
    }
    void run()
    document.addEventListener("visibilitychange", back)
    return () => {
      live = false
      look.current = () => {}
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", back)
    }
  }, [ask, change])

  const reachNow = useCallback(async () => {
    const b = leadBridge()
    if (!ask || !b || reach) return reach
    try {
      const got = await b.leadReach(ask)
      change(ask, { reach: got })
      return got
    } catch {
      // No daemon here: messages go through the channel.
      return null
    }
  }, [ask, reach, change])

  const send = useCallback(
    async (what: Omit<TurnSend, keyof TurnAsk>): Promise<Submitted> => {
      const b = leadBridge()
      if (!ask || !b) return { refused: null, why: "" }
      const { sent, turn } = await submit(b, { ...ask, ...what })
      if (turn) change(ask, { turns: (was) => put(was, turn) })
      if (sent === "unsure") change(ask, { reach: null })
      else setDetour(sent === "taken" ? null : { ask, code: sent.refused, why: sent.why })
      look.current()
      return sent
    },
    [ask, change]
  )

  const withdraw = useCallback(
    async (turn: LeadTurn): Promise<TurnAnswer> => {
      const b = leadBridge()
      if (!ask || !b) return { refused: null, why: "" }
      const got = await b.leadWithdraw(ask, turn.payload)
      if ("turn" in got) change(ask, { turns: (was) => put(was, got.turn) })
      look.current()
      return got
    },
    [ask, change]
  )

  const refused = detour && detour.ask === ask ? detour : null
  const off = reach && !reach.takes && !EVERY_DAY.has(reach.code) ? reach : null
  const why = off ?? refused
  const code = why?.code ?? null
  const said = why?.why
  const shown = useMemo(() => (said === undefined ? null : { code, why: said }), [code, said])
  return useMemo(() => ({ turns, reach, detour: shown, reachNow, send, withdraw }), [turns, reach, shown, reachNow, send, withdraw])
}
