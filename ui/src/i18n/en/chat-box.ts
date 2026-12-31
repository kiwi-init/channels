import type { Msg } from "~/i18n/en"
import { addWords } from "~/i18n/i18n"

const words = {
  "chat.attach.up.to": "Up to {count} images in one message",
  "chat.attach.up.to.files": "Up to {count} files in one message",
  "chat.attach.not.image": "{name} isn't a PNG, JPEG, GIF or WebP",
  "chat.attach.too.big": "{name} is empty or too big to send",
  "chat.attach.unreadable": "{name} couldn't be read",
  "chat.attach.drop": "Drop images to attach",
  "chat.attach.drop.files": "Drop files to attach",
  "chat.attach.attached": "Attached images",
  "chat.attach.attached.files": "Attached files",
  "chat.attach.remove.name": "Remove {name}",
  "chat.attach.remove": "Remove",
  "chat.composer.doc.closed": "Not sent: the shared doc closed while your reply was checked. It is still in the composer.",
  "chat.composer.image": "Image",
  "chat.composer.add.to.message": "Add to the message",
  "chat.composer.commands": "Commands",
  "chat.composer.stashed.title": "Stashed drafts ({keys} brings back the newest)",
  "chat.composer.stashed.count": "{n} stashed",
  "chat.composer.quoting": "Quoting {name}",
  "chat.composer.quoting.task": "Quoting {task}'s description",
  "chat.composer.replying.to": "Replying to {name}",
  "chat.composer.cancel.reply": "Cancel reply",
  "chat.composer.cancel.reply.esc": "Cancel reply (Esc)",
  "chat.composer.add.image.gif": "Add an image or a GIF",
  "chat.composer.gif.failed": "That GIF couldn't be loaded",
  "chat.composer.message": "Message",
  "chat.composer.say.about.it": "Say something about it",
  "chat.composer.reply.to": "Reply to {name}",
  "chat.composer.send": "Send",
  "chat.composer.key.runs.it": "{key} runs it",
  "chat.composer.back.from.stash": "Back from the stash",
  "chat.composer.stashed": "Stashed",
  "chat.composer.not.stashed": "Not stashed: this computer's storage is full. Your words stay in the box.",
  "chat.composer.left": "{count} left",
  "chat.composer.key.brings.back": "{key} brings it back",
  "chat.composer.lost.file": "its file didn't fit in the stash",
  "chat.composer.lost.files": "its {count} files didn't fit in the stash",
} as const satisfies Record<string, Msg>

addWords(words)

export default words
