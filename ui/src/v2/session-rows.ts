import type { SaidRow, SessionRow, ToolStep } from "@kiwi/core/agent-session.ts"

import type { Message } from "~/model"
import { aboutMessages } from "~/v2/now-line"

export type Step = ToolStep | (SaidRow & { kind: "thought" })

export type Block =
  | { kind: "steps"; key: string; at: number; steps: Step[] }
  | { kind: "message"; key: string; at: number; m: Message }
  | { kind: "row"; key: string; at: number; row: Exclude<SessionRow, ToolStep> }

export const SHOWN_STEPS = 6

export function keepRows(was: readonly SessionRow[], next: SessionRow[]): SessionRow[] {
  const before = new Map(was.map((r) => [r.id, r]))
  return next.map((r) => {
    const old = before.get(r.id)
    return old && JSON.stringify(old) === JSON.stringify(r) ? old : r
  })
}

const isStep = (r: SessionRow): r is Step => r.kind === "tool" || r.kind === "thought"

export function blocksOf(rows: readonly SessionRow[], messages: readonly Message[], more: boolean): Block[] {
  const from = more ? (rows[0]?.at ?? 0) : 0
  const said = messages.filter((m) => m.at >= from)
  const out: Block[] = []
  let next = 0
  const before = (at: number) => {
    for (; next < said.length && said[next]!.at <= at; next++) out.push({ kind: "message", key: `m:${said[next]!.seq}`, at: said[next]!.at, m: said[next]! })
  }
  for (const row of rows) {
    before(row.at)
    const last = out.at(-1)
    if (!isStep(row)) out.push({ kind: "row", key: row.id, at: row.at, row })
    else if (last?.kind === "steps") last.steps.push(row)
    else out.push({ kind: "steps", key: row.id, at: row.at, steps: [row] })
  }
  before(Number.POSITIVE_INFINITY)
  return out
}

export interface PlacedRow {
  row: SessionRow
  at: number
  posted: boolean
  live: boolean
}

export interface Said {
  posts: readonly number[]
  asks: readonly number[]
}

const isMessage = (r: SessionRow): boolean => "message" in r && r.message !== undefined

function turnStarts(rows: readonly SessionRow[], { posts, asks }: Said): number[] {
  const starts: number[] = []
  let midTurn = false
  rows.forEach((r, i) => {
    if (r.kind === "prompt" && midTurn) {
      const from = rows[starts.at(-1)!]!.at
      const post = posts.findLast((at) => at >= from && at < r.at)
      if (post !== undefined && asks.some((at) => at > post && at <= r.at)) starts.push(i)
    } else if (i === 0 || r.kind === "prompt") starts.push(i)
    if (r.kind === "tool") midTurn = r.state !== "stopped"
    else if (r.kind === "thought") midTurn = true
    else if (r.kind === "text" || r.kind === "failed") midTurn = false
  })
  return starts
}

export function placeRows(rows: readonly SessionRow[], said: Said, working: boolean): PlacedRow[] {
  const { posts } = said
  const starts = turnStarts(rows, said)
  return starts.flatMap((start, t) => {
    const next = starts[t + 1]
    const turn = rows.slice(start, next)
    const from = turn[0]!.at
    const to = next === undefined ? Number.POSITIVE_INFINITY : rows[next]!.at
    const post = posts.findLast((at) => at >= from && at < to)
    const live = working && next === undefined
    const tail = post !== undefined && !live && !turn.some((r) => r.at > post && r.kind === "tool" && !plumbing(r))
    return turn.filter((row) => !isMessage(row)).map((row) => ({ row, at: tail && row.kind !== "failed" ? Math.min(row.at, post) : row.at, posted: post !== undefined, live }))
  })
}

export type Stretch = { kind: "fold"; key: string; rows: SessionRow[] } | { kind: "said"; key: string; rows: SessionRow[] } | { kind: "live"; key: string; rows: SessionRow[] }

export function stretchesOf(placed: readonly PlacedRow[], from: number, to: number | null): Stretch[] {
  const last = placed.at(-1)
  const running = last?.live && last.row.kind === "tool" && last.row.state === "running" ? last : null
  const out: Stretch[] = []
  for (const p of placed) {
    if (p === running ? to !== null : p.at <= from || (to !== null && p.at > to)) continue
    const { row } = p
    const live = p.live && to === null
    if (live && (plumbing(row) || (p === last && p.posted && row.kind === "text"))) continue
    const said = (row.kind === "text" && !p.posted) || (row.kind === "failed" && (!p.posted || to === null))
    const kind = live ? "live" : said ? "said" : "fold"
    const open = out.at(-1)
    if (open?.kind === kind) open.rows.push(row)
    else out.push({ kind, key: `${kind}:${row.id}`, rows: [row] })
  }
  return out
}

const plumbing = (r: SessionRow): boolean => r.kind === "prompt" || r.kind === "compacted" || (r.kind === "tool" && aboutMessages(r))

const PEEKED = 4

export function lastRows(rows: readonly SessionRow[]): (ToolStep | SaidRow)[] {
  return rows
    .filter((r): r is ToolStep | SaidRow => r.kind === "tool" || r.kind === "text")
    .slice(-PEEKED)
    .map((r) => (r.kind === "tool" ? r : { ...r, text: (r.text.trim().split(/\n\s*\n/)[0] ?? "").replace(/[*`#]/g, "").replace(/\s+/g, " ").trim() }))
}
