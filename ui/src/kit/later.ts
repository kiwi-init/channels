import { createElement, use, type ComponentType } from "react"

const warms: (() => Promise<unknown>)[] = []

export function later<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let ready: ComponentType<P> | null = null
  let shown: Promise<ComponentType<P>> | null = null
  const fetched = () => load().then((c) => (ready = c))
  warms.push(fetched)
  return function Later(props: P) {
    return createElement(ready ?? use((shown ??= fetched())), props)
  }
}

export function warmLater(): void {
  window.setTimeout(() => {
    for (const warm of warms)
      void warm().catch(() => {
        // A chunk that fails to warm loads again when it is first shown, and its boundary reports that failure.
      })
  }, 1500)
}
