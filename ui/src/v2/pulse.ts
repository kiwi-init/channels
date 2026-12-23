import type { AgentState } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { lineOf } from "~/v2/lead-state"

export function pulseWords(state: AgentState, name: string): { shown: string; spoken: string } {
  if (state.kind === "working") return { shown: `${name} · ${state.text}`, spoken: `${name} · ${t("v2.pulse.working")}` }
  const words =
    state.kind === "listening"
      ? t("v2.pulse.listening", { name })
      : state.kind === "asleep"
        ? t("v2.pulse.asleep", { name })
        : state.kind === "off"
          ? t("v2.lead.side.off", { name })
          : state.kind === "stopped"
            ? t("v2.lead.side.stopped", { name })
            : `${name} · ${lineOf(state).word}`
  return { shown: words, spoken: words }
}
