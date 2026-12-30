import { useState } from "react"

export function useAsShown<T>(open: boolean, now: T, latest: T = now): [T, () => void] {
  const [held, hold] = useState({ open, shown: now })
  if (held.open !== open) hold({ open, shown: now })
  return [open && held.open ? held.shown : now, () => hold({ open, shown: latest })]
}
