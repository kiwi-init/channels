import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import type { Run } from "~/live/store"

export const roomOnly = (room: string | undefined): Pick<SendOptions, "room"> => (room === undefined || room === GENERAL_ROOM ? {} : { room })

export async function sendAnswer(run: Run, m: Wire, body: string, opts: Omit<SendOptions, "room">): Promise<number> {
  const room = run.state.placeOf.has(m.seq) ? run.state.roomOf.get(m.seq) : undefined
  const at = room === undefined ? await (await import("~/live/where-is")).answerAt(run, m) : roomOnly(room)
  return run.send(body, { re: [m.seq], ...opts, ...at })
}
