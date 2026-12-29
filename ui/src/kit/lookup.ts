import { useEffect, useRef, useState } from "react"

export function useLookup<T>(subject: string) {
  const [busy, setBusy] = useState(false)
  const going = useRef<symbol | null>(null)
  const cancel = () => {
    going.current = null
    setBusy(false)
  }
  useEffect(
    () => () => {
      going.current = null
      setBusy(false)
    },
    [subject]
  )
  const look = (ask: () => Promise<T | null>, found: (it: T) => void) => {
    if (going.current) return
    const mine = Symbol()
    going.current = mine
    setBusy(true)
    void ask()
      .catch(() => null)
      .then((it) => {
        if (going.current !== mine) return
        cancel()
        if (it !== null) found(it)
      })
  }
  return { busy, look, cancel }
}
