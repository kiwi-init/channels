import { useEffect, useEffectEvent, useSyncExternalStore } from "react"

import type { Pending } from "~/live/map"
import { onUnsent, resendDue, unsentIn } from "~/live/unsent"

const RESEND_EVERY_MS = 15_000

export const useUnsent = (room: string): Pending[] => useSyncExternalStore(onUnsent, () => unsentIn(room))

export function useResend(room: string, connected: boolean, retry: (key: number) => Promise<number>, landed: ReadonlySet<string>): void {
  const unsent = useUnsent(room)
  const resend = useEffectEvent(() => void resendDue(room, Date.now(), retry, landed))
  const owed = connected && unsent.some((p) => p.failed !== undefined && !p.held)
  useEffect(() => {
    if (!owed) return
    resend()
    const timer = setInterval(resend, RESEND_EVERY_MS)
    return () => clearInterval(timer)
  }, [owed])
}
