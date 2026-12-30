import type { ChannelState } from "@kiwi/core/state.ts"

const LOOK_MS = 50
const GONE_MS = 1_000

export async function readUpTo(run: () => { state: Pick<ChannelState, "head"> } | null, seq: number): Promise<void> {
  for (let now = run(); (now?.state.head ?? 0) < seq; now = run()) await new Promise((r) => setTimeout(r, now ? LOOK_MS : GONE_MS))
}
