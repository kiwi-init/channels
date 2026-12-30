import { personOf } from "@kiwi/core/room-rules.ts"
import { isPerson } from "@kiwi/core/state.ts"

import "~/i18n/en/live-later"
import { t } from "~/i18n/i18n"
import { appCan } from "~/live/app-can"
import { dmRoomFor } from "~/live/dm"
import type { Pending } from "~/live/map"
import type { DmFrom } from "~/live/over-relay"
import { DmNotYet } from "~/live/refused"
import type { DmAim, DmWaits } from "~/model"

export async function roomMadeFor({ ch, me, state, dmOnce, roster, settled }: DmFrom, name: string, { aim, dmRoom }: Pick<Pending, "aim" | "dmRoom">): Promise<{ room: string | null; aim: DmAim }> {
  const not = (waits: DmWaits) => new DmNotYet(waits, t(`live.channel.dm.${waits}`, { name }))
  if (!settled) throw not("soon")
  const whose = (pk: string): string => {
    const r = roster.find((x) => x.pk === pk)
    return r ? personOf(r, roster) : `seat:${pk}`
  }
  const named = roster.filter((r) => r.name === name)
  if (!aim && new Set(named.map((r) => whose(r.pk))).size > 1) throw not("unclear")
  const seat = named.find((r) => r.active)
  const latest = seat ?? named[0]
  const meant = aim?.pk ?? latest?.pk
  if (meant === undefined || !latest) throw not("left")
  if (seat && (whose(seat.pk) !== whose(meant) || (aim?.person && !isPerson(seat)))) throw not("other")
  const to = aim ?? { pk: meant, person: isPerson(latest) }
  const had = dmRoom ?? (to.person || isPerson(latest) ? dmRoomFor(state, me, meant) : undefined)
  if (had !== undefined) return { room: had, aim: to }
  if (!seat) throw not("left")
  if (!isPerson(seat)) return { room: null, aim: to }
  const { pk, xpk } = seat
  if (!xpk) throw not("old")
  const room = await dmOnce(pk, async () => {
    if (!(await appCan("makeDm"))) return undefined
    try {
      return await ch.makeDm({ name, pk, xpk })
    } catch (err) {
      if (/no such call|not a call|unknown call/i.test(err instanceof Error ? err.message : String(err))) return undefined
      throw not("soon")
    }
  })
  if (room === undefined) throw not("update")
  return { room, aim: to }
}
