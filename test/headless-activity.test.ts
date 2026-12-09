import { describe, expect, test } from "bun:test";
import { Inbox } from "../src/headless/process.ts";
import type { AgentProcess } from "../src/headless/session.ts";
import { startAgent } from "../src/headless/start.ts";

function fake() {
  const out = new Inbox<string>();
  const proc: AgentProcess = { write: () => {}, closeInput: () => {}, lines: out, exited: new Promise(() => {}), stderrTail: () => "", kill: () => out.close() };
  return { proc, out };
}

describe("any line a provider prints counts as a sign of life", () => {
  for (const provider of ["claude", "codex", "agy"] as const) {
    test(`${provider}: a line no event maps still moves lastActivity`, async () => {
      const f = fake();
      const agent = startAgent({ provider, bin: provider, cwd: "/tmp", brief: "hi" }, () => f.proc);
      const drain = (async () => {
        for await (const _ of agent.events) void _;
      })();
      const was = agent.lastActivity();
      await Bun.sleep(5);
      f.out.push(JSON.stringify({ jsonrpc: "2.0", method: "item/agentReasoning/delta", params: { delta: "thinking" } }));
      await Bun.sleep(20);
      expect(agent.lastActivity()).toBeGreaterThan(was);
      f.out.close();
      await Promise.race([drain, Bun.sleep(200)]);
    });
  }
});
