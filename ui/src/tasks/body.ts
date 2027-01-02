import "~/i18n/en/live-later"
import { TASK_BODY_MAX_LENGTH } from "@kiwi/core/protocol.ts"
import { t } from "~/i18n/i18n"

export const bodyTooLong = (text: string): string | null => (text.trim().length > TASK_BODY_MAX_LENGTH ? t("live.rare.body.too.long", { max: String(TASK_BODY_MAX_LENGTH) }) : null)
