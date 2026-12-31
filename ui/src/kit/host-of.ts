import "~/i18n/en/live-view"
import { t } from "~/i18n/i18n"

export function hostOf(url: string): string | null {
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).host || null
  } catch {
    // Not a URL: each caller says what to show instead.
    return null
  }
}

export const relayName = (url: string | undefined): string => (url && hostOf(url)) || t("live.relay.unreadable")
