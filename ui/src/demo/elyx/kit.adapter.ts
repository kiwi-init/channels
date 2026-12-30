import type { Failure } from "~/kit/failed"
import type { Toast } from "~/kit/toasts"
import type { Usage } from "~/model"

export function toast({ text = "Copied", tone = "info" }: { text?: string; tone?: "info" | "error" } = {}, index = 0): Toast {
  return { id: index, text, tone }
}

export function failure({
  message = "Couldn't compact the history. Check your connection and try again.",
  details = "fetch failed: ECONNREFUSED",
}: {
  message?: string
  details?: string
} = {}): Failure {
  return { said: message, raw: details || null }
}

export function usage({ used = 640, limit = 1000 }: { used?: number; limit?: number } = {}): Usage {
  return { plan: "free", blocked: used >= limit, used, limit, channels: 2, resetsAt: Date.now() + 6 * 3_600_000, upgradeUrl: "https://channels.kiwiinit.com" }
}
