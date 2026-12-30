import { storage } from "~/live/unsent-shelf"

export const OLDER_DRAFTS = "kiwi:drafts"
export const OLDER_STASH = "kiwi:stash"

const forgotten: ((key: string) => boolean)[] = []

export function sessionShelf(): Storage | null {
  try {
    return sessionStorage
  } catch {
    // No session storage: nothing older is in it.
    return null
  }
}

function isAnyLeft(): boolean {
  try {
    return [storage()?.getItem(OLDER_DRAFTS), storage()?.getItem(OLDER_STASH), sessionShelf()?.getItem(OLDER_DRAFTS)].some((saved) => typeof saved === "string")
  } catch {
    // Not readable now: the next start looks again.
    return false
  }
}

export async function takeOlder(forget?: (key: string) => boolean): Promise<void> {
  if (forget) forgotten.push(forget)
  if (!isAnyLeft()) return
  try {
    const { takeOver } = await import("~/chat/older-boxes")
    takeOver((key) => forgotten.some((isForgotten) => isForgotten(key)))
  } catch {
    // The part that reads it didn't load: what the older app saved stays for the next start.
  }
}
