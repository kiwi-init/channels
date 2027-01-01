import "~/i18n/en/live-later"
import type { BlockChange } from "~/model"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"

export interface DocChange {
  chat: string
  id: string
  isGone: () => boolean
  start: (refusedAfter: () => void) => Promise<BlockChange>
  over: () => void
}

interface Late {
  change: DocChange
  helps: boolean
  saidGone?: boolean
}

const newest = new Map<string, symbol>()
const last = new Map<string, symbol>()
const late = new Map<string, Map<string, Late>>()
const showing = new Map<string, () => void>()

export function refusedLater({ chat, id, isGone }: Pick<DocChange, "chat" | "id" | "isGone">, isNews = true): void {
  const open = late.get(chat) ?? new Map<string, Late>()
  const had = open.get(id)
  if (newest.has(id) || (had ? had.saidGone || !isGone() : !isNews)) return
  had?.change.over()
  open.set(id, { change: { chat, id, isGone, start: () => Promise.resolve("stuck"), over: () => {} }, helps: false })
  late.set(chat, open)
  show(chat)
}

async function settle(change: DocChange): Promise<boolean> {
  const { chat, id } = change
  const turn = Symbol(id)
  newest.set(id, turn)
  last.set(id, turn)
  let isGone = false
  const end = await change.start(() => {
    if (last.get(id) === turn) refusedLater({ chat, id, isGone: () => isGone })
  })
  if (newest.get(id) !== turn) {
    change.over()
    return false
  }
  newest.delete(id)
  const open = late.get(chat) ?? new Map<string, Late>()
  const was = open.get(id)
  open.delete(id)
  was?.change.over()
  const isOpen = end === "late" || end === "stuck"
  if (isOpen) open.set(id, { change, helps: end === "late" })
  else {
    isGone = change.isGone()
    change.over()
  }
  if (open.size) late.set(chat, open)
  else late.delete(chat)
  return was !== undefined || isOpen
}

function wordsFor(open: readonly Late[]): string {
  if (open.length > 1) return t("live.rare.doc.not.changed", { count: open.length })
  return t(open[0]?.change.isGone() ? "live.rare.doc.not.deleted" : "live.rare.doc.not.edited")
}

function forget(chat: string): void {
  const open = late.get(chat)
  late.delete(chat)
  for (const { change } of open?.values() ?? []) change.over()
}

async function tryAgain(chat: string): Promise<void> {
  const open = late.get(chat)
  if (!open) return
  const again = [...open.values()].filter((l) => l.helps).map((l) => l.change)
  for (const { id } of again) open.delete(id)
  if (!open.size) late.delete(chat)
  await Promise.all(again.map(settle))
  if (late.has(chat)) show(chat)
}

function show(chat: string): void {
  const open = [...(late.get(chat)?.values() ?? [])]
  if (!open.length) return showing.get(chat)?.()
  for (const l of open) l.saidGone = l.change.isGone()
  const lasts = {
    key: `doc-late:${chat}`,
    until: (over: () => void) => {
      showing.set(chat, over)
      return () => void (showing.get(chat) === over && showing.delete(chat))
    },
    closed: () => forget(chat),
  }
  announce(wordsFor(open), "error", open.some((l) => l.helps) ? { label: t("live.rare.doc.again"), run: () => void tryAgain(chat), lasts } : { lasts })
}

export async function followDocChange(change: DocChange): Promise<void> {
  if (await settle(change)) show(change.chat)
}
