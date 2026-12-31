import type { Msg } from "~/i18n/en"

export default {
  "chat.drafts.too.long": "Too long to send: {length} characters, {over} over the {limit} limit",
  "chat.drafts.back.composer": "Not sent: {why}. It's back in the composer.",
  "chat.drafts.back.stash": "Not sent: {why}. It's in the stash: {keys} brings it back{lost}.",
  "chat.drafts.lost.image": "; its image didn't fit in the stash",
  "chat.drafts.lost.images": "; its {count} images didn't fit in the stash",
  "chat.message.not.sent": "Couldn't send",
  "chat.message.not.confirmed": "Not confirmed: it may already have arrived",
  "chat.message.attachments.lost": "Not confirmed, and its attachments can't be read",
} as const satisfies Record<string, Msg>
