import { useState } from "react"

export function useAsShown<T>(open: boolean, now: T): [T, () => void] {
  const [held, hold] = useState({ open, shown: now })
  const look = () => hold({ open, shown: now })
  if (held.open !== open) look()
  return [open && held.open ? held.shown : now, look]
}
