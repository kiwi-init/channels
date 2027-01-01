import { bridge } from "@kiwi/secrets/secrets.ts"

export type Haptic = "alignment" | "levelChange" | "generic"

export function haptic(kind: Haptic): void {
  bridge()
    ?.haptic(kind)
    .catch(() => {
      // A haptic is a nicety: one that can't be played leaves the action as it was.
    })
}
