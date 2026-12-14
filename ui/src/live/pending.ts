import { decodeJoinCode } from "@kiwi/core/crypto.ts"
import { t } from "~/i18n/i18n"
import { inviteOwner } from "~/live/invites"

export function pendingTitle(code: string): string {
  const owner = inviteOwner(code)
  if (owner) return t("live.pending.title.owner", { owner })
  try {
    return t("live.pending.title.code", { id: decodeJoinCode(code).roomId.slice(0, 4).toUpperCase() })
  } catch {
    return t("live.pending.title")
  }
}
