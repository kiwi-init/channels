import "~/i18n/en/live-later"
import { dmPlan } from "@kiwi/app/dm-plan.ts"
import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import type { DmFrom } from "~/live/over-relay"
import { DmNotYet } from "~/live/refused"
import type { DmAim, DmWaits } from "~/model"

export const whyWaits = (waits: DmWaits, name: string): string => t(`live.channel.dm.${waits}`, { name })

export async function roomMadeFor(from: DmFrom, name: string, row: Pick<Pending, "aim" | "dmRoom">): Promise<{ room: string | null; aim: DmAim }> {
  const not = (waits: DmWaits) => new DmNotYet(waits, whyWaits(waits, name))
  if (!from.settled) throw not("soon")
  const plan = dmPlan(from, name, row)
  if (plan.kind === "hold") throw not(plan.why)
  if (plan.kind === "room") return { room: plan.room, aim: plan.aim }
  if (plan.kind === "open") return { room: null, aim: plan.aim }
  const room = await from.dmOnce(plan.seat.pk, async () => {
    try {
      return await from.ch.makeDm(plan.seat)
    } catch {
      // Whatever kept their room from being made, the message waits in the list and never goes out open.
      throw not("soon")
    }
  })
  return { room, aim: plan.aim }
}
