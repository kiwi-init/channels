import { t } from "~/i18n/i18n"
import type { Pulse } from "~/v2/parts"

export function pulseWords(pulse: Pulse, name: string, doing?: string): { shown: string; spoken: string } {
  if (pulse === "working") return { shown: `${name} · ${doing ?? t("v2.pulse.working")}`, spoken: `${name} · ${t("v2.pulse.working")}` }
  const words =
    pulse === "listening" ? t("v2.pulse.listening", { name }) : pulse === "asleep" ? t("v2.pulse.asleep", { name }) : pulse === "unsure" ? t("v2.pulse.unsure", { name }) : t("v2.pulse.off", { name })
  return { shown: words, spoken: words }
}
