import type { HarnessRow, KnownHarness } from "@kiwi/core/harnesses.ts"
import { KIT_PROBED, type Kit } from "@kiwi/core/kits.ts"
import { SPAWN_HARNESSES, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { harnessOf } from "~/live/map"
import { SOON_MS } from "~/live/paced"
import type { App, Harness } from "~/model"

export const LISTED: Partial<Record<Harness, KnownHarness>> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  gemini: "gemini",
  cursor: "cursor",
  grok: "grok",
  kimi: "kimi",
  mimo: "mimo",
  pi: "pi",
  agy: "agy",
  mcode: "mcode",
}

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
      ...(r.kit ? { kit: r.kit } : {}),
      ...(r.kitState ? { kitState: r.kitState } : {}),
    })
  }
  return [...out.values()]
}

export function spawnChoices(harnesses: App["harnesses"]): { id: SpawnHarness; installed: boolean; kit?: Kit }[] {
  return SPAWN_HARNESSES.map((id) => {
    const h = harnesses.find((x) => x.id === id)
    return { id, installed: h?.installed ?? !harnesses.length, ...(h?.kit ? { kit: h.kit } : {}) }
  })
}

export function waitsForKit(rows: readonly HarnessRow[]): boolean {
  return rows.some((r) => !!r.path && !r.kit && (r.kitState ? r.kitState === "asking" : (KIT_PROBED as readonly string[]).includes(r.harness)))
}

export const KIT_AGAIN_MS = 4_000

export function askAgainIn(rows: readonly HarnessRow[]): number | null {
  if (!rows.length) return SOON_MS
  return waitsForKit(rows) ? KIT_AGAIN_MS : null
}

export function harnessAsk(ask: () => Promise<HarnessRow[]>, took: (rows: HarnessRow[]) => void): () => Promise<number | null> {
  return () =>
    ask().then(
      (rows) => {
        took(rows)
        return askAgainIn(rows)
      },
      () => SOON_MS
    )
}

export function kitOf(harnesses: App["harnesses"], id: SpawnHarness): Kit | undefined {
  return harnesses.find((h) => h.id === id)?.kit
}
