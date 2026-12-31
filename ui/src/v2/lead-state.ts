import "~/i18n/en/v2"
import "~/i18n/en/live-view"
import "~/i18n/en/shell-view"
import { neverState, type AgentState } from "~/agent-state"
import { t } from "~/i18n/i18n"

export interface StateLine {
  tone: "working" | "listening" | "asleep" | "unsure" | "off" | "trouble"
  word: string
  since?: number
  why?: string
}

export function lineOf(state: AgentState): StateLine {
  switch (state.kind) {
    case "ended":
      return { tone: "off", word: t("v2.agents.ended", { why: state.why }) }
    case "stopped":
      return { tone: "off", word: t("v2.agents.stopped") }
    case "starting":
      return { tone: "unsure", word: t("v2.agents.starting") }
    case "deaf":
      return { tone: "trouble", word: t("doing.deaf.short"), why: t("doing.deaf") }
    case "unarmed":
      return { tone: "trouble", word: t("shell.sidebar.unarmed.short"), why: state.why }
    case "limit":
      return { tone: "trouble", word: t("v2.agents.limit"), why: state.why }
    case "working":
      return { tone: "working", word: state.text, ...(state.since ? { since: state.since } : {}) }
    case "waiting":
    case "command":
      return { tone: "listening", word: state.text }
    case "unsure":
      return { tone: "unsure", word: t("doing.unknown") }
    case "listening":
      return { tone: "listening", word: t("v2.lead.listening") }
    case "asleep":
      return { tone: "asleep", word: t("v2.lead.asleep") }
    case "off":
      return { tone: "off", word: t("v2.lead.off") }
    default:
      return neverState(state)
  }
}

export function tally(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
