import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import type { Run } from "~/live/store"

export const roomOnly = (room: string | undefined): Pick<SendOptions, "room"> => (room === undefined || room === GENERAL_ROOM ? {} : { room })

export async function sendAnswer(run: Run, m: Wire, body: string, opts: Omit<SendOptions, "room">): Promise<number> {
  const { answerAt } = await import("~/live/where-is")
  return run.send(body, { to: [m.from], re: [m.seq], ...opts, ...(await answerAt(run, m)) })
}
