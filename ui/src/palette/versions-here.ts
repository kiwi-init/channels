import "~/i18n/en/shell-later"
import { docOf } from "~/chat/doc-of"
import { t } from "~/i18n/i18n"
import type { Channel, Where } from "~/model"
import type { Nav } from "~/nav"

export function versionsHere(channel: Channel, nav: Nav): { thread: string; name: string; here: boolean } | null {
  const where: Where = nav.panel?.kind === "task" ? { kind: "task", task: nav.panel.task } : nav.where
  const thread = docOf(channel, where)
  if (!thread || !channel.docs?.[thread]) return null
  const name = where.kind === "task" ? `T${where.task}` : where.kind === "room" ? `#${channel.rooms.find((r) => r.id === where.room)?.name ?? where.room}` : t("palette.finder.this.conversation")
  return { thread, name, here: where.kind !== "task" && where.kind !== "room" }
}
