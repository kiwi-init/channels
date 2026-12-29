import { IMAGE_TYPES } from "~/chat/attach"
import type { Channel, Message, Upload, Where } from "~/model"
import { sameWhere } from "~/nav"

export const lastOwn = (messages: readonly Message[], where: Where, inThread?: number): Message | undefined => {
  const last = messages.findLast(
    (m) => (m.canChange || m.local?.mine) && sameWhere(m.where, where) && (inThread === undefined ? m.inThread === undefined : m.inThread === inThread || m.seq === inThread)
  )
  return last?.local ? undefined : last
}

export const goesStraight = (direct: Channel["direct"], where: Where, files: readonly Upload[]): boolean =>
  !!direct && where.kind === "room" && where.room === "general" && (!files.length || (direct.images && files.every((f) => IMAGE_TYPES.has(f.mime))))
