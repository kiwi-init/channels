import "~/i18n/en/live-later"
import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { rootOf } from "@kiwi/core/room-rules.ts"
import { threadRoute, whereabouts, type Whereabouts } from "@kiwi/core/state/where-is.ts"
import { t } from "~/i18n/i18n"
import { roomOnly } from "~/live/answer"
import type { Run } from "~/live/store"
import type { Where } from "~/model"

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

export async function placeOf(run: Run, seq: number): Promise<Where> {
  const { place, room } = await whereIs(run, seq)
  if (place.kind === "task") return { kind: "task", task: place.task }
  if (place.kind === "main") return { kind: "room", room: room ?? "general" }
  const me = rootOf(run.me, run.state.members)
  const [a, b] = place.with
  return a === me ? { kind: "dm", with: b } : b === me ? { kind: "dm", with: a } : { kind: "theirs", between: [a, b] }
}
