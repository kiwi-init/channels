import "~/i18n/en/v2"
import type { AgentState } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { lineOf } from "~/v2/lead-state"
import type { NowLine } from "~/v2/now-line"

export function pulseWords(state: AgentState, name: string, line?: NowLine): { shown: string; spoken: string } {
  if (line?.busy || (!line && state.kind === "working")) return { shown: `${name} · ${line?.text ?? lineOf(state).word}`, spoken: `${name} · ${t("v2.pulse.working")}` }
  const words =
    state.kind === "listening"
      ? t(line ? "v2.pulse.idle" : "v2.pulse.listening", { name })
      : state.kind === "asleep"
        ? t("v2.pulse.asleep", { name })
        : state.kind === "off"
          ? t("v2.lead.side.off", { name })
          : state.kind === "stopped"
            ? t("v2.lead.side.stopped", { name })
            : `${name} · ${line?.text ?? lineOf(state).word}`
  return { shown: words, spoken: words }
}
