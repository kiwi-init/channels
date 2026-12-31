import "~/i18n/en/v2"
import { specTitle } from "@kiwi/core/state.ts"

import { oneLine } from "~/chat/earlier"
import { lineOf } from "~/home"
import { t } from "~/i18n/i18n"
import type { Channel, Task } from "~/model"
import { openAsks } from "~/needs/open"
import { nickname } from "~/names"
import { openTasks } from "~/tasks/open"
import { wordsPlain, wordsRaw, wrote, type Words } from "~/words"

export interface Need {
  id: string
  at: number
  text: string
  what: string
  task?: number
}

export interface Decision {
  id: string
  at: number
  by: string
  question: string
  why: string
  answer: string
  before?: string
  opens: { to: "message"; seq: number } | { to: "spec"; ask: number } | null
}

export function boardNeeds(channel: Channel): Need[] {
  return openAsks(channel)
    .filter((a) => a.kind !== "spec")
    .sort((a, b) => a.at - b.at)
    .map((a) => {
      const line = lineOf(channel, a)
      return { id: a.id, at: a.at, text: line.text, what: line.what, ...(a.kind === "review" || a.kind === "quiet" ? { task: a.task } : {}) }
    })
}

export function boardTasks(channel: Channel): Task[] {
  const elsewhere = new Set([...(channel.specs ?? []).flatMap((s) => s.tasks), ...boardNeeds(channel).flatMap((n) => n.task ?? [])])
  return openTasks(channel)
    .filter((task) => !elsewhere.has(task.id) && !task.cancelled)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

function asked(text: string): { question: string; why: string } {
  const [first = "", ...rest] = text.trim().split(/\n\s*\n|\n/)
  return { question: first.trim(), why: rest.join(" ").replace(/\s+/g, " ").trim() }
}

export const boardTitle = (ask: number, text: Words): Words => wrote(specTitle({ ask, text: wordsRaw(text) }))

function summaryOf(channel: Channel, text: Words): string {
  const line = wordsRaw(text)
    .split("\n")
    .find((l) => l.trim() && !/^\s*(#|[-*+] |\d+\. |```|\|)/.test(l))
  return line ? oneLine(wrote(line), channel.nicknames) : ""
}

const messageAt = (id: string): Decision["opens"] => (/^\d+$/.test(id) ? { to: "message", seq: Number(id) } : null)

export function boardDecisions(channel: Channel): Decision[] {
  const plain = (words: Parameters<typeof wordsPlain>[0]): string => wordsPlain(words, channel.nicknames)
  const answered = channel.asks.flatMap((a): Decision[] =>
    a.kind === "question" && a.answer ? [{ id: a.id, at: a.answer.at, by: nickname(channel, a.answer.by), ...asked(plain(a.text)), answer: plain(a.answer.text), opens: messageAt(a.id) }] : []
  )
  const settled = (channel.settled ?? []).map((s): Decision => {
    const last = s.overruled
    return {
      id: s.id,
      at: last?.at ?? s.at,
      by: nickname(channel, last ? channel.you : s.by),
      ...asked(plain(s.question)),
      answer: plain(last?.text ?? s.answer),
      ...(last ? { before: t("v2.board.instead", { answer: plain(s.answer), who: nickname(channel, s.by) }) } : {}),
      opens: messageAt(s.id),
    }
  })
  const specs = (channel.specs ?? []).flatMap((s): Decision[] => {
    const verdict = s.result?.auto ? undefined : s.result
    const mark = verdict ?? s.approved
    if (!mark) return []
    const text = verdict ? s.text : (s.approved?.text ?? s.text)
    const said = verdict ? (verdict.verdict === "accepted" ? "v2.board.accepted" : "v2.board.dropped") : "v2.board.approved"
    return [
      {
        id: `spec-${s.ask}`,
        at: mark.at,
        by: nickname(channel, mark.by),
        question: verdict?.note ? plain(verdict.note) : summaryOf(channel, text),
        why: "",
        answer: t(said, { title: plain(boardTitle(s.ask, text)) }),
        opens: { to: "spec", ask: s.ask },
      },
    ]
  })
  return [...answered, ...settled, ...specs].sort((a, b) => b.at - a.at)
}
