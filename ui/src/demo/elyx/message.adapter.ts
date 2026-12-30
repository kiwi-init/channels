import type { Compacted, Message } from "~/model"
import type { Comment } from "~/specs/read"
import { wrote } from "~/words"

type From = "atlas" | "win" | "pixel" | "maya" | "jow"

export function message({
  text = "PR #43 is up. The theme applies before first paint, so a reload never flashes.",
  from = "atlas",
  state = "sent",
  reactions = true,
  replies = 0,
}: {
  text?: string
  from?: From
  state?: "sent" | "sending" | "failed"
  reactions?: boolean
  replies?: number
} = {}): Message {
  const at = Date.now() - 4 * 60_000
  return {
    seq: 900,
    from,
    at,
    text: wrote(text),
    where: { kind: "room", room: "general" },
    ...(state === "sending" ? { pending: true } : {}),
    ...(state === "failed" ? { failed: "the relay didn't answer" } : {}),
    ...(reactions
      ? {
          reactions: [
            { emoji: "🔥", by: ["jow", "maya"] },
            { emoji: "👀", by: ["win"] },
          ],
        }
      : {}),
    ...(replies > 0 ? { thread: { replies, last: at + 60_000, people: ["win", "jow"] } } : {}),
  }
}

export function comment({
  text = "Own rows read better in Numbers than nesting.",
  from = "pixel",
  quote = "Subtasks as their own rows",
}: {
  text?: string
  from?: From
  quote?: string
} = {}): Comment {
  return { m: message({ text, from, reactions: false }), text, quote }
}

export function compacted({
  summary = "Release week. **T9** is merged; the rest is polish.\n\n- **T12** (win): PR #43 is up for review.\n- **T13** (win): tag v1.0.0, waiting on your OK.",
}: {
  summary?: string
} = {}): Compacted {
  return { summary, through: 125, by: "atlas", at: Date.now() - 60_000, seq: 901 }
}
