import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"

import { t } from "~/i18n/i18n"
import { aimed, aimedById, type Aimed, type Seen } from "~/live/lead-turns"
import type { Pending } from "~/live/map"
import { sendRow, type DmFrom } from "~/live/over-relay"
import { changeUnsent } from "~/live/unsent"
import type { Owner } from "~/live/unsent-shelf"
import type { SendExtras, Where } from "~/model"

const LANDS_MS = 60_000
const UNKNOWN_MS = 10_000
const WORDS_MS = 5_000

export interface LiveView extends Seen {
  messages: readonly Wire[]
  from: DmFrom
}

interface Reply {
  owner: Owner
  row: Pending
  opts: SendExtras & { replyId: string; replyFrom: string }
  options: (view: LiveView, opts: SendExtras) => SendOptions
  inTurn: (run: () => Promise<number>) => Promise<number>
  stillGoes: () => void
}

const notSent = (): Error => new Error(t("chat.message.not.sent"))

export class Landing {
  private view: LiveView | null = null
  private isOpen = false
  private readonly waiting = new Set<{ look: () => void; stop: () => void }>()

  saw(view: LiveView): void {
    this.view = view
    for (const { look } of [...this.waiting]) look()
  }

  opens(): () => void {
    this.isOpen = true
    return () => {
      this.isOpen = false
      for (const { stop } of [...this.waiting]) stop()
    }
  }

  now(): LiveView {
    if (!this.isOpen || !this.view) throw notSent()
    return this.view
  }

  async target(message: { id: string; from: string }, slow: () => void): Promise<Aimed> {
    this.now()
    const since = Date.now()
    return new Promise((resolve, reject) => {
      const over = () => {
        this.waiting.delete(waiter)
        timers.forEach(clearTimeout)
      }
      const look = () => {
        const view = this.now()
        const { at, source } = aimedById(message, view)
        const wait = source?.isGone ? 0 : source || view.turns === null ? LANDS_MS : UNKNOWN_MS
        if (at.seq === undefined && Date.now() - since < wait) return
        over()
        resolve(at)
      }
      const stop = () => {
        over()
        reject(notSent())
      }
      const waiter = { look, stop }
      const timers = [setTimeout(slow, WORDS_MS), setTimeout(look, UNKNOWN_MS), setTimeout(look, LANDS_MS)]
      this.waiting.add(waiter)
      look()
    })
  }
}

const waitsFor = (owner: Owner, id: string) => () => void changeUnsent(owner, (list) => list.map((p) => (p.id === id && p.failed === undefined ? { ...p, awaits: true as const } : p)))

export async function landedAt(landing: Landing, owner: Owner, where: Where, re: number, held: string | undefined): Promise<number | undefined> {
  const { replyTo, replyId: id, replyFrom: from } = aimed({ replyTo: re }, landing.now())
  const slow = held === undefined ? () => {} : waitsFor(owner, held)
  const seq = replyTo ?? (id === undefined || from === undefined ? undefined : (await landing.target({ id, from }, slow)).seq)
  if (seq !== undefined) await (await import("~/live/where-is")).staysIn(landing.now().from, seq, where)
  return seq
}

export async function sendReply(landing: Landing, { owner, row, opts, options, inTurn, stillGoes }: Reply): Promise<number> {
  const { replyId, replyFrom, ...rest } = opts
  const at = await landing.target({ id: replyId, from: replyFrom }, waitsFor(owner, row.id))
  const found: SendExtras = at.seq === undefined ? rest : { ...rest, replyTo: at.seq, ...(at.from === undefined ? {} : { replyFrom: at.from }) }
  return inTurn(async () => {
    const view = landing.now()
    return sendRow(view.from, owner, row, found, options(view, found), () => {
      landing.now()
      stillGoes()
    })
  })
}
