import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "live.open.not.here": "That link opens a channel this app isn't in.",
  "live.open.no.message": "That link's message #{n} isn't in this channel.",
  "live.open.far.message": "Couldn't reach that link's message #{n} .",
  "live.open.no.task": "That link's task {id} isn't in this channel.",
  "live.actions.remove.member.failed": "Couldn't remove {name}.",
  "live.relay.unreadable": "an unreadable address",
  "doing.deaf": "not listening: messages won't wake it",
  "doing.deaf.short": "not listening",
  "now.check.failed": "{check} failed",
  "now.checks.failed.count": "{count} checks failed",
  "now.checks.failed": "checks failed",
  "now.checks.running": "checks running",
  "now.checks.passed": "checks passed",
  "now.checks.none": "no checks yet",
  "now.review.owed": "review owed",
  "now.shipped.in": "shipped in {release}",
  "now.pr.merged": "{pr} merged",
  "now.done": "done",
  "now.working": "{count} working",
  "now.merged.today": "{count} merged today",
  "now.need.you": { one: "{count} needs you", other: "{count} need you" },
} as const satisfies Record<string, Msg>

addWords(words)

export default words
