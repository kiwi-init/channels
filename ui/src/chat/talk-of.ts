import type { Message } from "~/model"

export const talkOf = (list: readonly Message[]): Message[] => list.filter((m) => !m.system || m.leftOut)
