import type { HarnessRow, KnownHarness } from "@kiwi/core/harnesses.ts"
import { SPAWN_HARNESSES, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import { harnessName } from "@kiwi/app/harness.ts"
import { harnessOf } from "~/live/map"
import type { App, Harness } from "~/model"

export const LISTED: Partial<Record<Harness, KnownHarness>> = { claude: "claude", codex: "codex", opencode: "opencode", gemini: "gemini", cursor: "cursor", grok: "grok", agy: "agy", mcode: "mcode" }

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

export function spawnChoices(harnesses: App["harnesses"]): { id: SpawnHarness; installed: boolean }[] {
  const known = new Map(harnesses.map((h) => [h.id, h.installed]))
  return SPAWN_HARNESSES.map((id) => ({ id, installed: known.get(id) ?? !harnesses.length }))
}
