import type { Channel, Message } from "~/model"

const DESIGN = { kind: "room", room: "design" } as const
const THREADS: readonly number[] = [112, 127]

const threaded = (m: Message): boolean => THREADS.includes(m.seq) || (m.inThread !== undefined && THREADS.includes(m.inThread))

export function withRoomThreads(c: Channel): Channel {
  const elsewhere = c.messages.filter((m) => !(m.where.kind === "room" && m.where.room === DESIGN.room))
  return { ...c, messages: elsewhere.map((m) => (threaded(m) ? { ...m, where: DESIGN } : m)) }
}
