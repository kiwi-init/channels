import type { HarnessRow, KnownHarness } from "@kiwi/core/harnesses.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { harnessOf } from "~/live/map"
import type { App, Harness } from "~/model"

const HARNESS_RETRY_MS = 1_000
const HARNESS_TRIES = 60

export function harnessLoader(
  ask: () => Promise<HarnessRow[]>,
  take: (rows: HarnessRow[]) => void,
  wait: number = HARNESS_RETRY_MS,
  tries: number = HARNESS_TRIES
): { load: () => void; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null
  let seq = 0
  const halt = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }
  const run = (left: number): void => {
    halt()
    const mine = ++seq
    void ask()
      .catch((): HarnessRow[] => [])
      .then((rows) => {
        if (mine !== seq) return
        if (rows.length) take(rows)
        else if (left > 0) timer = setTimeout(() => run(left - 1), wait)
      })
  }
  return {
    load: () => run(tries),
    stop: () => {
      seq++
      halt()
    },
  }
}

export const LISTED: Partial<Record<Harness, KnownHarness>> = { claude: "claude", codex: "codex", opencode: "opencode", gemini: "gemini", cursor: "cursor", grok: "grok", agy: "agy" }

export function harnessChoices(rows: readonly HarnessRow[]): App["harnesses"] {
  const out = new Map<string, App["harnesses"][number]>()
  for (const r of rows) {
    const id = harnessOf(r.harness)
    if (!id || !LISTED[id] || out.has(id)) continue
    out.set(id, {
      id,
      label: harnessName(r.harness),
      installed: !!r.path,
      ...(r.version ? { version: r.version } : {}),
      ...(r.path ? { path: r.path } : {}),
    })
  }
  return [...out.values()]
}
