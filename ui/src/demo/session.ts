import type { AgentDoing, SessionAnswer, SessionAsk, SessionRow, StepDoes, ToolStep } from "@kiwi/core/agent-session.ts"

const START = Date.now() - 6 * 60_000
const s = (n: number): number => START + n * 1000

const tool = (n: number, does: StepDoes, more: Partial<ToolStep>): ToolStep => ({ id: `t${n}`, at: s(n), kind: "tool", does, tool: does, state: "done", ended: s(n + 1), opens: true, ...more })

const ROWS: SessionRow[] = [
  { id: "p1", at: s(0), kind: "prompt", text: "A message waits for you: read with `kiwi listen --now --for-me`." },
  tool(2, "run", { about: "kiwi listen --now --for-me" }),
  { id: "x1", at: s(6), kind: "text", text: "The installer writes its log **after** the service starts, so a failed start leaves nothing to read. I'll find where the service is registered first." },
  { id: "h1", at: s(9), kind: "thought", text: "The scheduled task runs as the user, so the log folder may not exist yet on a fresh machine." },
  tool(11, "search", { about: "New-ScheduledTask" }),
  tool(14, "read", { about: "src/service/windows.ts" }),
  tool(17, "read", { about: "src/service/log.ts" }),
  tool(20, "read", { about: "test/service-windows.test.ts" }),
  tool(24, "edit", { about: "src/service/windows.ts" }),
  tool(28, "edit", { about: "src/service/log.ts" }),
  tool(33, "run", { title: "Run the service tests", about: "bun test test/service-windows.test.ts", state: "failed", ended: s(52) }),
  tool(60, "read", { about: "src/service/paths.ts" }),
  {
    id: "x2",
    at: s(70),
    kind: "text",
    text: "One test fails: the log folder is made with the wrong separator. `join` fixes it.\n\n- `windows.ts` makes the folder before it starts the task\n- `log.ts` opens the file there",
  },
  tool(75, "edit", { about: "src/service/windows.ts" }),
  tool(340, "run", { title: "Run the whole service suite again", about: "bun test test/service-*.test.ts", state: "running" }),
]
delete (ROWS.at(-1) as ToolStep).ended

export function demoDoing(): AgentDoing[] {
  const last = ROWS.at(-1) as ToolStep
  const idle = (agent: string, n: number): AgentDoing => ({ agent, working: false, step: { id: agent, at: s(n), kind: "text" } })
  return [
    { agent: "win", working: true, step: last },
    { agent: "pixel", working: true, step: { id: "h", at: Date.now() - 4_000, kind: "thought" } },
    { agent: "orbit", working: true, step: { ...tool(300, "read", { about: "crates/relay/src/limits.rs", state: "running" }) } },
    idle("sumi", -720),
  ]
}

export function demoSession(ask: Omit<SessionAsk, "room">): SessionAnswer {
  if (ask.agent !== "win") return { hosted: true, working: false, rows: [], more: false, seen: null }
  if (ask.row) {
    const row = ROWS.find((r) => r.id === ask.row)
    const about = row?.kind === "tool" ? row.about : undefined
    return {
      hosted: true,
      working: true,
      body: {
        ...(about ? { input: about } : {}),
        output:
          "bun test v1.4.2\n\ntest/service-windows.test.ts:\n(pass) registers the task for the user\n(fail) makes the log folder first\n  expected C:\\\\Users\\\\win\\\\logs, got C:/Users/win/logs\n\n 11 pass\n 1 fail",
      },
    }
  }
  if (ask.seen === "1") return { hosted: true, working: true, same: true, seen: "1" }
  return { hosted: true, working: true, rows: ROWS, more: false, seen: "1" }
}

const NOW = Date.now()
const ago = (sec: number, does: StepDoes, more: Partial<ToolStep>): ToolStep => ({
  id: `l${sec}`,
  at: NOW - sec * 1000,
  kind: "tool",
  does,
  tool: does,
  state: "done",
  ended: NOW - sec * 1000 + 900,
  opens: true,
  ...more,
})

const LEAD_NOW: ToolStep = ago(5, "run", { title: "Check the Linux run", about: "gh run watch 5120", state: "running" })
delete LEAD_NOW.ended

const LEAD_ROWS: SessionRow[] = [
  ago(41, "run", { about: "kiwi listen --now" }),
  ago(39, "read", { about: "docs/plan.md" }),
  ago(37, "search", { about: "step 3" }),
  ago(35, "read", { about: "scripts/web-bundle.ts" }),
  ago(32, "run", { about: "kiwi reply 128" }),
  { id: "lx", at: NOW - 26_000, kind: "text", text: "Step 3 moves to the end. I'll change the plan and see if the Linux run is still green." },
  ago(22, "edit", { about: "docs/plan.md" }),
  ago(15, "run", { title: "List the open runs", about: "gh run list" }),
  LEAD_NOW,
]

export const leadDoing = (): AgentDoing[] => [...demoDoing(), { agent: "atlas", working: true, step: LEAD_NOW }]

const REST_ROWS: SessionRow[] = [
  { id: "rp", at: NOW - 41_000, kind: "prompt", text: "A message waits for you: read with `kiwi listen --now --for-me`." },
  ago(40, "run", { about: "kiwi listen --now --for-me" }),
  ago(38, "read", { about: "docs/plan.md" }),
  ago(32, "run", { about: "kiwi reply 128" }),
  { id: "rq", at: NOW - 28_000, kind: "prompt", text: "A message waits for you: read with `kiwi listen --now --for-me`." },
  { id: "rx", at: NOW - 26_000, kind: "text", text: "I told jow in the main chat that step 3 runs once at the end." },
]

export const restDoing = (): AgentDoing[] => [...demoDoing(), { agent: "atlas", working: false, step: { id: "rx", at: NOW - 26_000, kind: "text" } }]

export function restSession(ask: Omit<SessionAsk, "room">): SessionAnswer {
  if (ask.agent !== "atlas" || ask.row) return demoSession(ask)
  return { hosted: true, working: false, rows: REST_ROWS, more: false, seen: "r" }
}

export function leadSession(ask: Omit<SessionAsk, "room">): SessionAnswer {
  if (ask.agent !== "atlas" || ask.row) return demoSession(ask)
  if (ask.seen === "l") return { hosted: true, working: true, same: true, seen: "l" }
  return { hosted: true, working: true, rows: LEAD_ROWS, more: false, seen: "l" }
}
