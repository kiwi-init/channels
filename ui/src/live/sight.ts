import { useState } from "react"

interface Sight<S extends object> {
  target: S
  fields: string[]
  values: unknown[]
  whole: boolean
  seen: S
}

function sightOf<S extends object>(target: S): Sight<S> {
  const sight: Sight<S> = { target, fields: [], values: [], whole: false, seen: target }
  const known = new Set<string>()
  sight.seen = new Proxy({} as S, {
    get(_, field) {
      const got = Reflect.get(sight.target, field) as unknown
      if (typeof field === "string" && !known.has(field)) {
        known.add(field)
        sight.fields.push(field)
        sight.values.push(got)
      }
      return got
    },
    has(_, field) {
      sight.whole = true
      return Reflect.has(sight.target, field)
    },
    ownKeys() {
      sight.whole = true
      return Reflect.ownKeys(sight.target)
    },
    getOwnPropertyDescriptor(_, field) {
      const own = Reflect.getOwnPropertyDescriptor(sight.target, field)
      return own && { ...own, configurable: true }
    },
  })
  return sight
}

function holds<S extends object>(sight: Sight<S>, now: S): boolean {
  if (sight.target === now) return true
  if (sight.whole) return false
  const fields = now as Record<string, unknown>
  for (let i = 0; i < sight.fields.length; i++) if (!Object.is(fields[sight.fields[i] ?? ""], sight.values[i])) return false
  return true
}

const sameDeps = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

export function sightMemo<S extends object, T>(): (source: S, compute: (seen: S) => T, deps: readonly unknown[]) => T {
  let last: { sight: Sight<S>; deps: readonly unknown[]; value: T } | undefined
  return (source, compute, deps) => {
    if (last && sameDeps(deps, last.deps) && holds(last.sight, source)) {
      last.sight.target = source
      return last.value
    }
    const sight = sightOf(source)
    last = { sight, deps, value: compute(sight.seen) }
    return last.value
  }
}

export function useSightMemo<S extends object, T>(source: S, compute: (seen: S) => T, deps: readonly unknown[]): T {
  const [memo] = useState(() => sightMemo<S, T>())
  return memo(source, compute, deps)
}
