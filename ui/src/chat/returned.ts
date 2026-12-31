import type { Returned } from "~/chat/drafts"
import { entriesUnder, isAim, optional, storage } from "~/live/unsent-shelf"
import type { SendExtras, Upload } from "~/model"

const BACK = "kiwi:back:"

const sumOf = (data: string): number => {
  let sum = 0
  for (let i = 0; i < data.length; i++) sum = (Math.imul(sum, 31) + data.charCodeAt(i)) | 0
  return sum
}

export const sameness = (text: string, files: readonly Upload[] = [], answered?: number | string): string =>
  JSON.stringify([answered ?? null, text.trim(), ...files.map((f) => [f.name, f.mime, f.data.length, sumOf(f.data)])])

export const hasFiles = (same: string | undefined): boolean => !!same?.endsWith("]]")

const isReturned = (v: unknown): v is Returned =>
  typeof v === "object" &&
  v !== null &&
  "id" in v &&
  typeof v.id === "string" &&
  "same" in v &&
  typeof v.same === "string" &&
  optional(v, "replyTo", "number") &&
  optional(v, "replyId", "string") &&
  optional(v, "replyFrom", "string") &&
  optional(v, "dmRoom", "string") &&
  (!("aim" in v) || isAim(v.aim))

type Reply = Pick<SendExtras, "replyTo" | "replyId" | "replyFrom">

const replyOf = ({ replyTo, replyId, replyFrom }: Reply): Reply => ({
  ...(replyTo === undefined ? {} : { replyTo }),
  ...(replyId === undefined ? {} : { replyId }),
  ...(replyFrom === undefined ? {} : { replyFrom }),
})

export const answerOf = ({ replyTo, replyId, replyFrom }: Reply): number | string | undefined => replyTo ?? (replyId === undefined ? undefined : `${replyFrom ?? ""}\n${replyId}`)

export const withReply = (opts: SendExtras, had: Reply | undefined): SendExtras => (!had || opts.replyTo !== undefined || opts.replyId !== undefined ? opts : { ...opts, ...replyOf(had) })

export const meantBy = (row: Reply & Pick<SendExtras, "aim" | "dmRoom"> & { id: string }): Returned => ({
  id: row.id,
  ...replyOf(row),
  ...(row.aim ? { aim: row.aim } : {}),
  ...(row.dmRoom === undefined ? {} : { dmRoom: row.dmRoom }),
})

export function returnedOnDisk(): [string, Returned][] {
  const on = storage()
  return entriesUnder(on, BACK).flatMap((name): [string, Returned][] => {
    try {
      const got: unknown = JSON.parse(on?.getItem(name) ?? "")
      return isReturned(got) ? [[name.slice(BACK.length), got]] : []
    } catch {
      // Junk in storage belongs to no draft.
      return []
    }
  })
}

export function keepReturned(key: string, message: Returned): boolean {
  try {
    const on = storage()
    on?.setItem(BACK + key, JSON.stringify(message))
    return on !== null
  } catch {
    // Full or off: the caller hears that it isn't kept.
    return false
  }
}

export function dropReturned(key: string): void {
  try {
    storage()?.removeItem(BACK + key)
  } catch {
    // Storage is off: nothing of it is on the disk.
  }
}

export function forgetReturnedOnDisk(mine: (key: string) => boolean): void {
  for (const name of entriesUnder(storage(), BACK)) if (mine(name.slice(BACK.length))) dropReturned(name.slice(BACK.length))
}
