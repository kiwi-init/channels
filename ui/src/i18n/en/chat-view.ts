import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "chat.cards.needs.you": "needs you",
  "chat.cards.checks.pass": "checks passed",
  "chat.cards.checks.fail": "checks failed",
  "chat.cards.checks.running": "checks running",
  "chat.cards.checks.none": "no checks",
  "chat.cards.merged": "merged",
  "chat.cards.closed": "closed",
  "chat.chatter.agents": "{count} agents",
  "chat.chatter.line": "{people} · {count} messages between agents",
  "chat.chatter.line.about": "{people} · {count} messages between agents about {tasks}",
  "chat.conversation.message.place": "Message {place}",
  "chat.conversation.members.only": "From here on, new messages are sent to you and {name} alone",
  "chat.conversation.new": "New",
  "chat.conversation.new.messages": { one: "{count} new message", other: "{count} new messages" },
  "chat.conversation.jump.latest": "Jump to latest",
  "chat.conversation.hide": "Hide",
  "chat.conversation.show": "Show",
  "chat.conversation.show.it": "Show it",
  "chat.conversation.show.them": "Show them",
  "chat.conversation.only.write": "Only {names} write here.",
  "chat.conversation.more.working": ", {count} more working",
  "chat.events.updates": "Activity",
  "chat.feed.image.loading": "Loading image…",
  "chat.left.out.fold": { one: "{count} message left out: {why}", other: "{count} messages left out: {why}" },
  "chat.left.out.bad.signature": "bad signature",
  "chat.left.out.bad.signatures": "bad signatures",
  "chat.left.out.refused": "refused",
  "chat.left.out.either": "bad signatures or refused",
  "chat.send.keys.enter": "Send (Enter)",
  "chat.suggest.tasks": "Tasks and specs",
  "chat.suggest.spec": "spec",
  "chat.suggest.people": "People",
  "chat.suggest.person": "person",
  "chat.suggest.agent": "agent",
  "chat.use.commands.compact": "Ask the lead for a summary to fold the history behind",
  "chat.use.commands.pause": "Pause the agents",
  "chat.use.commands.pause.note": "note",
  "chat.use.commands.resume": "Let the agents work again",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
