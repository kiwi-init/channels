import { bridge } from "@kiwi/secrets/secrets.ts"

export type Haptic = "alignment" | "levelChange" | "generic"

export function haptic(kind: Haptic): void {
  const b = bridge()
  if (typeof b?.haptic !== "function") return
  try {
    b.haptic(kind)
  } catch {
    // A haptic is a nicety: a bridge that can't play one leaves the action as it was.
  }
}
