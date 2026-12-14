import { unarmedAlert } from "@kiwi/core/protocol.ts"

import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import type { Person } from "~/model"
import { leadPulse, type Pulse } from "~/v2/parts"

type LeadTone = Pulse | "trouble"

export interface LeadLine {
  tone: LeadTone
  word: string
  since?: number
  why?: string
}

const WORDS: Record<Exclude<Pulse, "working">, () => string> = {
  listening: () => t("v2.lead.listening"),
  asleep: () => t("v2.lead.asleep"),
  unsure: () => t("v2.lead.unsure"),
  off: () => t("v2.lead.off"),
}

export function leadLine(person: Person, ended: string | null, now = Date.now()): LeadLine {
  if (ended) return { tone: "off", word: WORDS.off(), why: ended }
  const pulse = leadPulse(person)
  if (pulse !== "off") {
    const unarmed = unarmedAlert(person.unarmed, now)
    if (unarmed) return { tone: "trouble", word: t("shell.sidebar.unarmed.short"), why: unarmed }
    if (person.deaf) return { tone: "trouble", word: t("doing.deaf.short"), why: t("doing.deaf") }
    if (person.activity?.limit) return { tone: "trouble", word: t("v2.agents.limit"), why: person.activity.limit }
  }
  if (pulse === "working") {
    const live = liveOf(person)
    return { tone: "working", word: live?.text ?? t("doing.thinking"), ...(live?.since ? { since: live.since } : {}) }
  }
  return { tone: pulse, word: WORDS[pulse]() }
}

export function tally(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
