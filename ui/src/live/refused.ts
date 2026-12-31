import { t } from "~/i18n/i18n"
import type { DmWaits } from "~/model"

export class BackInBox extends Error {}

export class DmNotYet extends Error {
  constructor(
    readonly waits: DmWaits,
    why: string
  ) {
    super(why)
  }
}

export const notTheirs = ({ waits }: { waits?: DmWaits }): boolean => waits === "other" || waits === "unclear"

const FINAL = /^(?:BadRequest|TooLarge|ReadOnly|Denied|Forbidden)$/

export function refusal(err: unknown): string | null {
  if (err instanceof BackInBox) return err.message
  if (typeof err !== "object" || err === null || !("_tag" in err)) return null
  const message = "message" in err && typeof err.message === "string" ? err.message : t("live.refused.relay")
  if (err._tag === "Rejected") return message
  if (err._tag === "RelayError" && "tag" in err && typeof err.tag === "string" && FINAL.test(err.tag)) return message
  return null
}

const DAILY = /today's [\d,]+ messages/

export function dailyLimit(err: unknown): boolean {
  if (typeof err !== "object" || err === null || !("_tag" in err) || err._tag !== "RelayError") return false
  return "tag" in err && err.tag === "TooMany" && "message" in err && typeof err.message === "string" && DAILY.test(err.message)
}

export const limitWords = (why: string): boolean => DAILY.test(why)
