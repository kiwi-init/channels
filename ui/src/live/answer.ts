import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import { wireRoom, type ChannelState } from "@kiwi/core/state.ts"
import type { Run } from "~/live/store"

export function roomOnly(state: Pick<ChannelState, "rooms">, room: string | undefined): Pick<SendOptions, "room"> {
  const wire = wireRoom(state, room).room
  return wire === undefined || wire === GENERAL_ROOM ? {} : { room: wire }
}

export async function sendAnswer(run: Run, m: Wire, body: string, opts: Omit<SendOptions, "room">): Promise<number> {
  const room = run.state.placeOf.has(m.seq) ? run.state.roomOf.get(m.seq) : undefined
  const at = room === undefined ? await (await import("~/live/where-is")).answerAt(run, m) : roomOnly(run.state, room)
  return run.send(body, { re: [m.seq], ...opts, ...at })
}
