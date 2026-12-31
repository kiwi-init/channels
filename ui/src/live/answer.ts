import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import { wireRoom, type ChannelState } from "@kiwi/core/state.ts"
import type { Run } from "~/live/store"

export function roomOnly(state: Pick<ChannelState, "rooms">, room: string | undefined): Pick<SendOptions, "room"> {
  const wire = wireRoom(state, room).room
  return wire === undefined || wire === GENERAL_ROOM ? {} : { room: wire }
}

export async function sendAnswer(run: Run, m: Wire, body: string, opts: Omit<SendOptions, "room">): Promise<number> {
  const { answerAt } = await import("~/live/where-is")
  return run.send(body, { to: [m.from], ...opts, ...(await answerAt(run, m, opts.re)) })
}
