import { DEMO_CHANNEL } from "~/demo/data"
import { withSpecs } from "~/demo/specs"
import type { Spec, SpecAsk } from "~/model"
import { wrote } from "~/words"

const BY_STAGE = { draft: 150, queued: 186, working: 160, delivered: 170, accepted: 140 } as const
const BY_NEED = { approve: 150, changed: 160, result: 170 } as const

export function spec({
  title = "Drafts survive a restart",
  stage = "working",
}: {
  title?: string
  stage?: "draft" | "queued" | "working" | "delivered" | "accepted"
} = {}): Spec {
  const found = withSpecs(DEMO_CHANNEL).specs?.find((s) => s.ask === BY_STAGE[stage]) as Spec
  return { ...found, title: wrote(title) }
}

export function specAsk({ why = "approve" }: { why?: "approve" | "changed" | "result" } = {}): SpecAsk {
  const ask = BY_NEED[why]
  return { kind: "spec", id: `spec:${ask}:${why}`, at: Date.now() - 6 * 60_000, ask, why }
}
