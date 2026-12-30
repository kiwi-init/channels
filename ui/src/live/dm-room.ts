import "~/i18n/en/live-later"
import { t } from "~/i18n/i18n"
import { appCan } from "~/live/app-can"
import { dmInRoom } from "~/live/dm"
import type { DmFrom } from "~/live/over-relay"

export async function roomMadeFor({ ch, dmOnce, people, roster, settled }: DmFrom, other: string): Promise<string> {
  const waits = () => new Error(t("live.channel.dm.waits", { name: other }))
  if (!settled) throw waits()
  if (!dmInRoom({ people }, other)) throw new Error(t("live.channel.dm.left", { name: other }))
  const seat = roster.find((r) => r.active && r.name === other)
  if (!seat) throw waits()
  if (!seat.xpk) throw new Error(t("live.channel.dm.old", { name: other }))
  const { name, pk, xpk } = seat
  const room = await dmOnce(other, async () => {
    if (!(await appCan("makeDm"))) return undefined
    try {
      return await ch.makeDm({ name, pk, xpk })
    } catch (err) {
      if (/no such call|not a call|unknown call/i.test(err instanceof Error ? err.message : String(err))) return undefined
      throw waits()
    }
  })
  if (room === undefined) throw new Error(t("live.channel.dm.update", { name: other }))
  return room
}
