import type { ChannelState } from "@kiwi/core/state.ts"

type Read = () => { state: Pick<ChannelState, "head"> } | null

const LOOK_MS = 50
const AGAIN_MS = 1_000

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function answered(head: () => Promise<number>): Promise<number> {
  for (;;) {
    try {
      return await head()
    } catch {
      // The change is already with the relay, so a lost connection only means asking again.
      await pause(AGAIN_MS)
    }
  }
}

async function readUpTo(run: Read, seq: number): Promise<void> {
  for (let now = run(); (now?.state.head ?? 0) < seq; now = run()) await pause(now ? LOOK_MS : AGAIN_MS)
}

export async function readSent(sent: unknown, head: () => Promise<number>, run: Read): Promise<void> {
  if (sent) await readUpTo(run, typeof sent === "number" ? sent : await answered(head))
}
