import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "chat.message.show.less": "Show less",
  "chat.message.show.more": "Show more",
  "chat.message.image.failed": "Couldn't load image. Retry",
  "chat.message.image.gone": "Image no longer available",
  "chat.message.image.loading": "Loading image…",
  "chat.message.quoting": "Quoting {who}: {excerpt}. Show it",
  "chat.message.replying": "Replying to {who}: {line}. Show it",
  "chat.message.an.image": "an image",
  "chat.message.menu": "Message",
  "chat.message.edited": "edited",
  "chat.message.ask.lead": "Ask {name}",
  "chat.message.edited.at": "Edited {time}",
  "chat.local.waiting": "Not in the channel yet",
  "chat.local.refused": "Couldn't be copied to the channel",
  "chat.local.unknown": "May already be in the channel; not sent again",
  "chat.local.held": "{name} gets this after the current turn",
  "chat.local.unheard": "{name} couldn't answer this",
  "chat.local.take.back": "Take back",
  "chat.local.detour.unproved": "Your messages reach {name} through the channel: this computer couldn't confirm it's you.",
  "chat.local.detour.harness": "Your messages reach {name} through the channel: its harness can't take them directly.",
  "chat.local.detour": "Your messages reach {name} through the channel for now.",
  "chat.message.deleted": "Message deleted",
  "chat.message.not.sent.offline": "Couldn't send: no connection",
  "chat.message.not.sent.why": "Couldn't send: {why}",
  "chat.message.not.sent.limit": "Couldn't send: today's messages are used up",
  "chat.message.send.without": "Send without attachments",
  "chat.message.preparing": "Getting ready to send…",
  "chat.message.awaits": "Waiting for the message it answers…",
  "chat.message.remove": "Remove",
  "chat.message.retry": "Retry",
  "chat.message.back.to.draft": "Back to draft",
  "chat.message.delete": "Delete",
  "chat.message.actions": "Message actions",
  "chat.message.react": "React {emoji}",
  "chat.message.reply": "Reply",
  "chat.message.deleted.held": "Message deleted. Anyone who read it may still have it.",
  "chat.message.deleted.undo": "Undo",
  "chat.message.reply.thread": "Reply in thread",
  "chat.message.thread.replies": { one: "{count} reply", other: "{count} replies" },
  "chat.message.copy.text": "Copy text",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
