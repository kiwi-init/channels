import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"

import { t } from "~/i18n/i18n"
import { aimedById, sourceOf, type Aimed, type Seen } from "~/live/lead-turns"
import type { Pending } from "~/live/map"
import { sendRow, type DmFrom } from "~/live/over-relay"
import { changeUnsent } from "~/live/unsent"
import type { Owner } from "~/live/unsent-shelf"
import type { SendExtras } from "~/model"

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
  opts: SendExtras & { replyId: string }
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

  async target(id: string, from: string | undefined, slow: () => void): Promise<Aimed> {
    this.now()
    const since = Date.now()
    return new Promise((resolve, reject) => {
      const over = () => {
        this.waiting.delete(waiter)
        timers.forEach(clearTimeout)
      }
      const look = () => {
        const view = this.now()
        const at = aimedById(id, from, view)
        const source = sourceOf(id, view)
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

export async function sendReply(landing: Landing, { owner, row, opts, options, inTurn, stillGoes }: Reply): Promise<number> {
  const { replyId, replyFrom, ...rest } = opts
  const slow = () => void changeUnsent(owner, (list) => list.map((p) => (p.id === row.id && p.failed === undefined ? { ...p, awaits: true as const } : p)))
  const at = await landing.target(replyId, replyFrom, slow)
  const found: SendExtras = at.seq === undefined ? rest : { ...rest, replyTo: at.seq, ...(at.from === undefined ? {} : { replyFrom: at.from }) }
  return inTurn(async () => {
    const view = landing.now()
    return sendRow(view.from, owner, row, found, options(view, found), () => {
      landing.now()
      stillGoes()
    })
  })
}
