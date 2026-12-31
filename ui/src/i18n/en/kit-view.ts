import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "kit.bits.status.todo": "to do",
  "kit.bits.status.doing": "working",
  "kit.bits.status.review": "in review",
  "kit.bits.status.landing": "landing",
  "kit.bits.status.done": "done",
  "kit.bits.status.waiting": "needs you",
  "kit.bits.cancelled": "cancelled",
  "kit.bits.loading": "Loading…",
  "kit.boundary.channel.title": "This channel hit a problem",
  "kit.menu.open.more.for": "More for {label}",
  "kit.menu.open.more": "More",
  "kit.outside.not.opened": "Couldn't open the link. Copy it and open it in your browser.",
  "kit.outside.copy.link": "Copy link",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
