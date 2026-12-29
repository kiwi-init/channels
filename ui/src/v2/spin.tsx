import { useEffect, useRef } from "react"

import { motionOk } from "~/kit/motion"
import { subscribeNow } from "~/kit/time"

const ANGLES = ["rotate(0deg)", "rotate(60deg)", "rotate(120deg)", "rotate(180deg)", "rotate(240deg)", "rotate(300deg)"] as const
const STEP_MS = 250

const active = new Set<HTMLElement>()
let stop: (() => void) | null = null
let step = 0

export function registerSpinner(el: HTMLElement): () => void {
  if (typeof document === "undefined" || !motionOk()) return () => {}
  active.add(el)
  el.style.transform = ANGLES[step]!
  if (!stop) {
    stop = subscribeNow(STEP_MS, () => {
      if (!motionOk()) {
        for (const node of active) node.style.transform = ""
        return
      }
      step = (step + 1) % ANGLES.length
      const next = ANGLES[step]!
      for (const node of active) node.style.transform = next
    })
  }
  return () => {
    active.delete(el)
    if (active.size === 0 && stop) {
      stop()
      stop = null
    }
  }
}

export function Spin() {
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const el = ref.current
    return el ? registerSpinner(el) : undefined
  }, [])
  return <span ref={ref} className="v2-lead-spin" aria-hidden="true" />
}
