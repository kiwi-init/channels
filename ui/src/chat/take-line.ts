import "~/i18n/en/chat-box"
import "~/i18n/en/chat-later"
import { attached, boxHolds, drafts, edited, isReplyOtherOnDisk, noteBack } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { dropLine, lineOf, linesNow, park, showSavedLines } from "~/chat/stash"

export type Took = "taken" | "busy" | "unsaved" | "changed" | "gone"

async function takeNow(key: string, from: string, id: string): Promise<Took> {
  const isOtherFile = await attached.isOtherOnDisk(key)
  const line = linesNow(from).find((one) => one.id === id)
  if (!line) {
    showSavedLines()
    return "gone"
  }
  const holds = boxHolds(key)
  if (holds === "more") return "busy"
  if (isOtherFile || drafts.isOtherOnDisk(key) || isReplyOtherOnDisk(key)) return "changed"
  if (holds === "words" && !park(key, lineOf(key, drafts.get(key) ?? ""))) return "unsaved"
  drafts.set(key, line.text)
  edited(key)
  if (drafts.isSaved(key) || !drafts.hasDisk()) dropLine(from, id)
  noteBack(key)
  return "taken"
}

export async function takeLine(key: string, from: string, id: string): Promise<Took> {
  if (!("locks" in navigator)) return takeNow(key, from, id)
  return navigator.locks.request("kiwi:stash", () => takeNow(key, from, id))
}

const WHY = { busy: "chat.stash.box.in.use", changed: "chat.stash.box.changed", unsaved: "chat.composer.not.stashed" } as const

export const whyNot = (went: Took): string | null => (went === "taken" || went === "gone" ? null : t(WHY[went]))
