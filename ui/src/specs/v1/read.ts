// The v1 spec page's story of a spec, as it was before v2 (v2's page reads the spec as a mirror instead).
import "~/i18n/en/specs"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import type { Channel, Spec, Task } from "~/model"
import { nickname } from "~/names"
import { wordsPlain } from "~/words"
import { tasksOf } from "~/specs/read"

type Tone = "tone-quiet" | "tone-doing" | "tone-review" | "tone-decide" | "tone-live" | "tone-alert"

export interface StoryLine {
  at: number
  who: string
  text: string
  tone?: Tone
  task?: number
}

const MOVE_WORDS: Partial<Record<Task["history"][number]["what"], Key>> = {
  created: "specs.read.move.created",
  took: "specs.read.move.took",
  started: "specs.read.move.started",
  review: "specs.read.move.review",
  approved: "specs.read.move.approved",
  rejected: "specs.read.move.rejected",
  done: "specs.read.move.done",
  cancelled: "specs.read.move.cancelled",
  assigned: "specs.read.move.assigned",
  proof: "specs.read.move.proof",
  checkpoint: "specs.read.move.checkpoint",
}

const MOVE_TONES: Partial<Record<Task["history"][number]["what"], Tone>> = { approved: "tone-live", done: "tone-live", rejected: "tone-alert", review: "tone-review", cancelled: "tone-quiet" }

export function storyOf(channel: Channel, spec: Spec): StoryLine[] {
  const out: StoryLine[] = [{ at: spec.at, who: spec.by, text: t("specs.read.story.asked", { words: wordsPlain(spec.words, channel.nicknames) }) }]
  if (spec.edits > 0)
    out.push({
      at: spec.edited.at,
      who: spec.edited.by,
      text: spec.edits > 1 ? t("specs.read.story.edited", { count: spec.edits, who: spec.editors.map((n) => nickname(channel, n)).join(", ") }) : t("specs.read.story.wrote"),
    })
  if (spec.approved) out.push({ at: spec.approved.at, who: spec.approved.by, text: t("specs.read.story.approved"), tone: "tone-live" })
  for (const b of spec.backs) out.push({ at: b.at, who: b.by, text: t("specs.read.story.sent.back", { note: wordsPlain(b.note, channel.nicknames) }), tone: "tone-alert" })
  for (const task of tasksOf(channel, spec)) {
    const id = String(task.id)
    for (const h of task.history) {
      const verb = MOVE_WORDS[h.what]
      if (!verb) continue
      out.push({
        at: h.at,
        who: h.by,
        text:
          h.what === "created"
            ? t(verb, { task: id, title: wordsPlain(task.title, channel.nicknames) })
            : h.what === "assigned" && h.to
              ? t("specs.read.move.assigned.to", { task: id, who: nickname(channel, h.to) })
              : t(verb, { task: id }),
        task: task.id,
        ...(MOVE_TONES[h.what] ? { tone: MOVE_TONES[h.what] } : {}),
      })
    }
    const pr = task.pr
    if (pr?.at !== undefined) out.push({ at: pr.at, who: pr.by ?? task.owner ?? task.createdBy, text: t("specs.read.story.opened.pr", { pr: String(pr.number) }), task: task.id })
    if (pr?.mergedAt !== undefined)
      out.push({ at: pr.mergedAt, who: pr.by ?? task.owner ?? task.createdBy, text: t("specs.read.story.merged.pr", { pr: String(pr.number) }), task: task.id, tone: "tone-live" })
  }
  if (spec.result)
    out.push({
      at: spec.result.at,
      who: spec.result.by,
      text: spec.result.verdict === "accepted" ? t("specs.read.story.accepted") : t("specs.read.story.dropped"),
      tone: spec.result.verdict === "accepted" ? "tone-live" : "tone-quiet",
    })
  return out.sort((a, b) => a.at - b.at)
}

export function lastMove(channel: Channel, spec: Spec): number {
  return Math.max(spec.edited.at, spec.approved?.at ?? 0, ...tasksOf(channel, spec).map((t) => t.updatedAt))
}
