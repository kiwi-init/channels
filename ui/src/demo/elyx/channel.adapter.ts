import { DEMO_CHANNEL, DEMO_EMPTY, DEMO_GUEST } from "~/demo/data"
import { withSpecs } from "~/demo/specs"
import type { Channel } from "~/model"

export function channel({ scenario = "busy" }: { scenario?: "busy" | "new" | "guest" } = {}): Channel {
  switch (scenario) {
    case "busy":
      return withSpecs(DEMO_CHANNEL)
    case "new":
      return DEMO_EMPTY
    case "guest":
      return DEMO_GUEST
  }
}

export function hold({ note = "Waiting on the release key" }: { note?: string } = {}): NonNullable<Channel["hold"]> {
  return { note, by: "jow", at: Date.now() - 40 * 60_000 }
}

export function names(): ReadonlyMap<string, string> {
  return DEMO_CHANNEL.nicknames
}

export function taskIds(): ReadonlySet<number> {
  return new Set(DEMO_CHANNEL.tasks.map((task) => task.id))
}
