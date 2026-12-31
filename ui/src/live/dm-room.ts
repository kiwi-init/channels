import "~/i18n/en/live-later"
import { dmPlan } from "@kiwi/app/dm-plan.ts"
import { t } from "~/i18n/i18n"
import { appCan } from "~/live/app-can"
import type { Pending } from "~/live/map"
import type { DmFrom } from "~/live/over-relay"
import { DmNotYet } from "~/live/refused"
import type { DmAim, DmWaits } from "~/model"

export async function roomMadeFor(from: DmFrom, name: string, row: Pick<Pending, "aim" | "dmRoom">): Promise<{ room: string | null; aim: DmAim }> {
  const not = (waits: DmWaits) => new DmNotYet(waits, t(`live.channel.dm.${waits}`, { name }))
  if (!from.settled) throw not("soon")
  const plan = dmPlan(from, name, row)
  if (plan.kind === "hold") throw not(plan.why)
  if (plan.kind === "room") return { room: plan.room, aim: plan.aim }
  if (plan.kind === "open") return { room: null, aim: plan.aim }
  const room = await from.dmOnce(plan.seat.pk, async () => {
    if (!(await appCan("makeDm"))) return undefined
    try {
      return await from.ch.makeDm(plan.seat)
    } catch (err) {
      if (/no such call|not a call|unknown call/i.test(err instanceof Error ? err.message : String(err))) return undefined
      throw not("soon")
    }
  })
  if (room === undefined) throw not("update")
  return { room, aim: plan.aim }
}
