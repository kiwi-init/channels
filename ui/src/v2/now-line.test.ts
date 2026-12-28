import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import type { AgentDoing, ToolStep } from "@kiwi/core/agent-session.ts"

import { nowLine, stepWords } from "~/v2/now-line"

const NOW = 1_000_000
const step = (over: Partial<ToolStep>): ToolStep => ({ id: "t", at: NOW - 5_000, kind: "tool", does: "run", tool: "Bash", state: "running", about: "bun test", ...over })
const doing = (working: boolean, s: AgentDoing["step"]): AgentDoing => ({ agent: "win", working, step: s })
const working = { kind: "working", text: "running Bash" } as const

describe("what an agent is doing now", () => {
  test("a running tool is named with what it works on", () => {
    expect(nowLine(working, {}, doing(true, step({})), NOW)).toMatchObject({ text: "Running bun test", busy: true, at: NOW - 5_000 })
    expect(nowLine(working, {}, doing(true, step({ title: "Run the tests" })), NOW).text).toBe("Run the tests")
    expect(nowLine(working, {}, doing(true, step({ does: "read", about: "a.ts" })), NOW).text).toBe("Reading a.ts")
  })
  test("a step that just ended is said as done, and after a while the agent is thinking", () => {
    const ended = (ms: number) => doing(true, step({ state: "done", does: "edit", about: "a.ts", ended: NOW - ms }))
    expect(nowLine(working, {}, ended(1_000), NOW).text).toBe("Edited a.ts")
    expect(nowLine(working, {}, ended(60_000), NOW)).toMatchObject({ text: "Thinking", busy: true, at: NOW - 60_000 })
  })
  test("its own session wins over what the channel last heard", () => {
    expect(nowLine(working, {}, doing(false, step({ state: "done" })), NOW)).toMatchObject({ text: "Idle", busy: false })
    expect(nowLine({ kind: "asleep" }, {}, doing(true, null), NOW)).toMatchObject({ text: "Thinking", busy: true })
  })
  test("an agent on another computer says the tool the channel heard", () => {
    expect(nowLine(working, { activity: { state: "working", tool: "Bash" } }, undefined, NOW).text).toBe("Running a command")
    expect(nowLine(working, { activity: { state: "working", tool: "mcp__github__get_me" } }, undefined, NOW).text).toBe("Using get_me")
  })
  test("a command left running after the turn says so", () => {
    const activity = { state: "idle", command: { kind: "waits", what: "Watch for the first audit" } } as const
    expect(nowLine({ kind: "command", text: "x" }, { activity }, undefined, NOW)).toMatchObject({ text: "Running in the background: Watch for the first audit", busy: false })
  })
  test("trouble is never hidden by a step", () => {
    expect(nowLine({ kind: "limit", why: "quota" }, {}, doing(true, step({})), NOW)).toMatchObject({ busy: false, trouble: true })
  })
  test("Kiwi's own commands read as what they do", () => {
    expect(stepWords(step({ about: "kiwi listen --now" }), "now")).toBe("Reading its messages")
    expect(stepWords(step({ about: "/home/a/.kiwi/bin/kiwi send hi" }), "did")).toBe("Sent a message")
  })
})
