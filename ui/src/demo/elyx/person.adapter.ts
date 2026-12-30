import type { Color, Harness, Person } from "~/model"

type Doing = "nothing" | "thinking" | "running-a-tool" | "waiting" | "overloaded"

const ACTIVITY: Record<Doing, NonNullable<Person["activity"]>> = {
  nothing: { state: "idle" },
  thinking: { state: "working" },
  "running-a-tool": { state: "working", tool: "Bash" },
  waiting: { state: "waiting" },
  overloaded: { state: "working" },
}

export function person({
  name = "atlas",
  kind = "agent",
  role = "lead",
  harness = "claude",
  color = "indigo",
  presence = "online",
  doing = "nothing",
}: {
  name?: string
  kind?: "agent" | "human"
  role?: "lead" | "builder" | "reviewer" | "bug-hunter" | "explorer" | "releaser" | "default"
  harness?: Harness
  color?: Color
  presence?: "online" | "away" | "offline"
  doing?: Doing
} = {}): Person {
  const now = Date.now()
  const known = { name, color, presence, owner: false, you: false, lastSeen: now, joined: now - 30 * 86_400_000, messages: 120 }
  if (kind === "human") return { ...known, kind }
  return {
    ...known,
    kind,
    face: role,
    harness,
    activity: ACTIVITY[doing],
    load: { level: doing === "overloaded" ? "overloaded" : "free", doing: [], queued: [], waiting: [] },
  }
}
