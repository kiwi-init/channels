import "~/i18n/en/live-later"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { threadRoute, whereabouts, type Whereabouts } from "@kiwi/core/state/where-is.ts"
import { t } from "~/i18n/i18n"
import { roomOnly } from "~/live/answer"
import type { Run } from "~/live/store"

async function opened(run: Run, seq: number): Promise<Wire | undefined> {
  const { rows } = await run.ch.olderRows(seq + 1, 1)
  const [m] = await run.ch.openRows(rows)
  return m && !("unread" in m) && m.seq === seq ? m : undefined
}

export async function whereIs(run: Run, seq: number): Promise<Whereabouts> {
  const walk = whereabouts(run.state, seq)
  let step = walk.next()
  while (!step.done) {
    const up = step.value
    step = walk.next(run.messages.find((m) => m.seq === up) ?? (await opened(run, up)))
  }
  if (!step.value) throw new Error(t("live.rare.place.unknown"))
  return step.value
}

export async function answerAt(run: Run, m: Wire): Promise<Pick<SendOptions, "room" | "task" | "to" | "dm">> {
  const at = await whereIs(run, m.seq)
  const route = at.kept ? {} : threadRoute(run.state, run.me, at.place, [m.from])
  if ("refused" in route) throw new Error(route.refused)
  return { ...roomOnly(run.state, at.room), ...route }
}
