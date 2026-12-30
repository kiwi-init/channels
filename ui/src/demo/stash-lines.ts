import { showDemoLines, STASH_SHOT, type Stashed } from "~/chat/stash"

const MIN = 60_000
const DEMO: readonly Stashed[] = [
  { id: "demo-1", text: "@atlas is markdown lazy on the phone too, or only on desktop? asking before I sign off on T10", at: Date.now() - 20_000 },
  { id: "demo-2", text: "can we skip the mac signing until after the release? linux first", at: Date.now() - 12 * MIN },
  { id: "demo-3", text: "note: ask maya for the crash log from #112 before Friday", at: Date.now() - 26 * 60 * MIN },
]

export const seedStash = (): void => {
  if (STASH_SHOT) showDemoLines(DEMO)
}
