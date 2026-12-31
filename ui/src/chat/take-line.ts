import "~/i18n/en/chat-box"
import "~/i18n/en/chat-later"
import { attached, boxHolds, drafts, edited, emptyBox, isReplyOtherOnDisk, noteBack, replyIn, repliesTo, showAgain } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import { dropLine, lineOf, linesNow, park, showSavedLines } from "~/chat/stash"
import { DRAFT_ROW, draftRow, type Row } from "~/chat/stash-rows"
import { announce } from "~/kit/toasts"

export type Took = "taken" | "busy" | "unsaved" | "unmoved" | "changed" | "gone"

const isOther = (key: string): boolean => drafts.isOtherOnDisk(key) || isReplyOtherOnDisk(key)

async function takeStashed(key: string, from: string, id: string): Promise<Took> {
  const isOtherFile = await attached.isOtherOnDisk(key)
  const line = linesNow(from).find((one) => one.id === id)
  if (!line) {
    showSavedLines()
    return "gone"
  }
  const holds = boxHolds(key)
  if (holds === "more") return "busy"
  if (isOtherFile || isOther(key)) return "changed"
  if (holds === "words" && !park(key, lineOf(key, drafts.get(key) ?? ""))) return "unsaved"
  drafts.set(key, line.text)
  edited(key)
  if (drafts.isSaved(key) || !drafts.hasDisk()) dropLine(from, id)
  noteBack(key)
  return "taken"
}

function whyDraftStays(key: string, from: string): Took | null {
  const holds = boxHolds(key)
  if (holds === "more" || (holds === "words" && boxHolds(from) === "more")) return "busy"
  return isOther(key) || isOther(from) ? "changed" : null
}

function copyWords(key: string, from: string): Took | null {
  const line = boxHolds(key) === "words" ? lineOf(key, drafts.get(key) ?? "") : null
  if (line && !park(key, line)) return "unsaved"
  if (drafts.copy(from, key)) return null
  if (line) dropLine(key, line.id)
  return "unmoved"
}

async function copyDraft(key: string, from: string, { text }: Row): Promise<Took | null> {
  const files = attached.get(from)
  if (!files?.length) return copyWords(key, from)
  if (!(await attached.isFree(key))) return "busy"
  const at = await attached.copy(files, key)
  if (at === null) return "unmoved"
  const [isOtherFile, isCopyThere] = await Promise.all([attached.isOtherOnDisk(from), attached.isCopyThere(key, at)])
  const isChanged = isOtherFile || !isCopyThere || attached.get(from) !== files || (drafts.get(from) ?? "") !== text
  const why = whyDraftStays(key, from) ?? (isChanged ? "changed" : copyWords(key, from))
  if (why) attached.dropCopy(key, at)
  else attached.takeIn(key, files, at)
  return why
}

async function takeDraft(key: string, from: string): Promise<Took> {
  const areOther = await Promise.all([key, from].map((one) => attached.isOtherOnDisk(one)))
  const row = draftRow(from)
  if (!row) return "gone"
  const why = whyDraftStays(key, from) ?? (areOther.some(Boolean) ? "changed" : await copyDraft(key, from, row))
  if (why) return why
  edited(key)
  const isAnswer = replyIn(from) !== null || !repliesTo(from, null)
  emptyBox(from)
  noteBack(key)
  if (isAnswer) announce(t("chat.stash.without.reply"))
  return "taken"
}

const oneAtATime = <T>(act: () => Promise<T>): Promise<T> => ("locks" in navigator ? navigator.locks.request("kiwi:stash", act) : act())

export const takeLine = (key: string, from: string, id: string): Promise<Took> => oneAtATime(() => (id === DRAFT_ROW && from !== key ? takeDraft(key, from) : takeStashed(key, from, id)))

export const dropDraft = ({ from, text, files }: Row): Promise<void> =>
  oneAtATime(async () => {
    const isOtherFile = await attached.isOtherOnDisk(from)
    const now = draftRow(from)
    if (isOtherFile || isOther(from) || now?.text !== text || now.files.join("\n") !== files.join("\n")) return showAgain(from)
    emptyBox(from)
  })

const WHY = { busy: "chat.stash.box.in.use", changed: "chat.stash.box.changed", unsaved: "chat.composer.not.stashed", unmoved: "chat.stash.not.taken" } as const

export const whyNot = (went: Took): string | null => (went === "taken" || went === "gone" ? null : t(WHY[went]))
