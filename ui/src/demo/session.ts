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
