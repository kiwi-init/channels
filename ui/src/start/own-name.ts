import { freeHandle } from "@kiwi/core/handles.ts"
import { handleFor, nameKey, RESERVED_NAMES } from "@kiwi/core/membership.ts"
import { bridge } from "@kiwi/secrets/secrets.ts"

const ASK_MS = 2_000

export function nameFrom(user: string | undefined): string {
  const handle = user?.trim() ? handleFor(user) : ""
  return !handle || handle === "person" || RESERVED_NAMES.has(nameKey(handle)) ? freeHandle([]) : handle
}

export async function computerName(): Promise<string> {
  const b = bridge()
  if (!b || typeof b.capabilities !== "function") return nameFrom(undefined)
  try {
    const late = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ASK_MS))
    return nameFrom(await Promise.race([b.capabilities().then((c) => c.user), late]))
  } catch {
    // An app from before the computer's name was offered: a handle stands in.
    return nameFrom(undefined)
  }
}

export function startNaming(asked: { current: Promise<boolean> | null }, setName: (name: string) => Promise<boolean>, failed: () => void): () => void {
  let live = true
  const named = (asked.current ??= computerName().then(setName))
  void named
    .then((made) => {
      if (live && !made) failed()
    })
    .catch(() => {
      // Naming failed before the app could say why: the name form is the way forward.
      if (live) failed()
    })
  return () => {
    live = false
  }
}
