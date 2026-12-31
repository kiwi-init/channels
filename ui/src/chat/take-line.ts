import "~/i18n/en/chat-box"
import "~/i18n/en/chat-later"
import { attached, drafts, edited, noteBack, replyIn } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { dropLine, lineOf, linesNow, park, showSavedLines } from "~/chat/stash"

export type Took = "taken" | "busy" | "unsaved" | "changed" | "gone"

async function takeNow(key: string, from: string, id: string): Promise<Took> {
  const [words, files] = [drafts.reread(key), await attached.reread(key)]
  if (words || files) {
    noteBack(key)
    return "changed"
  }
  const line = linesNow(from).find((one) => one.id === id)
  if (!line) {
    showSavedLines()
    return "gone"
  }
  if (attached.get(key)?.length || replyIn(key)) return "busy"
  const text = drafts.get(key) ?? ""
  if (text.trim() && !park(key, lineOf(key, text))) return "unsaved"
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

export const whyNot = (went: Took): string | null => (went === "busy" ? t("chat.stash.box.in.use") : went === "unsaved" ? t("chat.composer.not.stashed") : null)
