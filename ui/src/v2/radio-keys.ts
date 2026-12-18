import type { KeyboardEvent } from "react"

import { stepOf } from "./access"

export function radioKeys<T>(values: readonly T[], value: T, pick: (v: T) => void): (e: KeyboardEvent<HTMLElement>) => void {
  return (e) => {
    const next = values[stepOf(e.key, values.indexOf(value), values.length)]
    if (next === undefined || next === value) return
    e.preventDefault()
    pick(next)
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[values.indexOf(next)]?.focus()
  }
}
