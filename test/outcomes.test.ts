import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Event, Kind, Message } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { outcomesLine, outcomesOf, scoresOf, scoresText, type Score } from "@kiwi/core/outcomes.ts";
import { usageOf } from "../src/headless/claude.ts";

const ids: Record<string, Identity> = {};
let seq = 0;
async function msg(from: string, kind: Kind, body: string, extra: { ev?: Event } = {}, at = seq + 1): Promise<Message> {
  seq++;
  const base = { v: 1 as const, id: crypto.randomUUID(), from, kind, body, ...extra, ts: at };
  const p = await sign(ids[from]!, base);
  return { ...p, seq, rts: at, sigOk: await verify(p) };
}
const ev = (from: string, e: Event, at?: number) => msg(from, "event", "", { ev: e }, at);

let roster: Roster;
beforeAll(async () => {
  for (const n of ["jon", "cla", "cod"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "cla", pk: ids.cla!.pk, owner: false, at: 1, active: true, kind: "agent" },
    { name: "cod", pk: ids.cod!.pk, owner: false, at: 2, active: true, kind: "agent" },
  ];
});

const MIN = 60_000;

describe("task outcomes for routing scores (T106)", () => {
  test("a finished task records harness, model, area, first-review result, rounds, wall time and its turns' cost", async () => {
    const add = await ev("jon", { op: "task.add", title: "Relay fix", owner: "cla", review: "jon" }, 1_000);
    const t = add.seq;
    const log = [
      add,
      await ev("cla", { op: "task.update", task: t, state: "doing" }, 10 * MIN),
      await ev("cla", { op: "turn", session: "s1", at: 20 * MIN, harness: "claude", model: "claude-opus-5-5", cost: 0.5, tokens: 1_000 }, 20 * MIN),
      await ev("cla", { op: "task.update", task: t, state: "review", areas: ["src/relay"] }, 30 * MIN),
      await ev("jon", { op: "task.update", task: t, state: "doing", verdict: "rejected", note: "not yet", round: 1 }, 40 * MIN),
      await ev("cla", { op: "turn", session: "s1", at: 50 * MIN, harness: "claude", model: "claude-opus-5-5", cost: 0.25, tokens: 500 }, 50 * MIN),
      await ev("cla", { op: "task.update", task: t, state: "review" }, 55 * MIN),
      await ev("jon", { op: "task.update", task: t, state: "done", verdict: "approved", note: "ok", round: 2 }, 70 * MIN),
      await ev("cla", { op: "turn", session: "s1", at: 90 * MIN, harness: "claude", cost: 9, tokens: 9 }, 90 * MIN),
    ];
    const state = fold(log, roster);
    expect(outcomesOf(state, log)).toEqual([
      { task: t, seat: "cla", harness: "claude", model: "claude-opus-5-5", areas: ["src/relay"], firstPass: false, rounds: 2, ms: 60 * MIN, at: 70 * MIN, cost: 0.75, tokens: 1_500 },
    ]);
  });

  test("scores group by harness × area: pass rate over reviewed tasks, mean rounds, median time, mean cost", async () => {
    const log: Message[] = [];
    const finish = async (owner: string, harness: string, area: string, firstPass: boolean, start: number, end: number) => {
      const add = await ev("jon", { op: "task.add", title: `${owner} in ${area}`, owner, review: "jon" }, start);
      log.push(add);
      log.push(await ev(owner, { op: "task.update", task: add.seq, state: "doing" }, start));
      log.push(await ev(owner, { op: "turn", session: owner, at: start + 1, harness }, start + 1));
      log.push(await ev(owner, { op: "task.update", task: add.seq, state: "review", areas: [area] }, start + 2));
      if (!firstPass) {
        log.push(await ev("jon", { op: "task.update", task: add.seq, state: "doing", verdict: "rejected", note: "no", round: 1 }, start + 3));
        log.push(await ev(owner, { op: "task.update", task: add.seq, state: "review" }, start + 4));
      }
      log.push(await ev("jon", { op: "task.update", task: add.seq, state: "done", verdict: "approved", note: "ok", round: firstPass ? 1 : 2 }, end));
    };
    await finish("cla", "claude", "src/relay", true, 0, 10 * MIN);
    await finish("cla", "claude", "src/relay", false, 20 * MIN, 50 * MIN);
    await finish("cod", "codex", "src/relay", true, 60 * MIN, 80 * MIN);
    await finish("cod", "codex", "ui/src", true, 90 * MIN, 95 * MIN);
    const scores = scoresOf(outcomesOf(fold(log, roster), log));
    expect(scores).toEqual([
      { harness: "claude", area: "src/relay", tasks: 2, reviewed: 2, firstPass: 0.5, rounds: 1.5, ms: 20 * MIN, cost: null, tokens: null },
      { harness: "codex", area: "src/relay", tasks: 1, reviewed: 1, firstPass: 1, rounds: 1, ms: 20 * MIN, cost: null, tokens: null },
      { harness: "codex", area: "ui/src", tasks: 1, reviewed: 1, firstPass: 1, rounds: 1, ms: 5 * MIN, cost: null, tokens: null },
    ]);
    expect(scoresText(scores).split("\n")[0]).toBe("src/relay · claude: 2 tasks · first review 50% of 2 · 1.5 rounds · median 20m");
  });

  test("a cancelled or unfinished task has no outcome", async () => {
    const a = await ev("jon", { op: "task.add", title: "Never mind", owner: "cla" }, 1);
    const b = await ev("jon", { op: "task.add", title: "Still going", owner: "cod" }, 2);
    const log = [a, b, await ev("cod", { op: "task.update", task: b.seq, state: "doing" }, 3), await ev("jon", { op: "task.update", task: a.seq, state: "done", close: "not needed" }, 4)];
    expect(outcomesOf(fold(log, roster), log).map((o) => o.task)).not.toContain(b.seq);
  });

  test("a card's harness name and a headless turn's spawn id score as one harness", async () => {
    const a = await ev("jon", { op: "task.add", title: "Interactive", owner: "cla" }, 1);
    const b = await ev("jon", { op: "task.add", title: "Headless", owner: "cod" }, 2);
    const log = [
      a,
      b,
      await ev("cla", { op: "card", harness: "claude-code" }, 3),
      await ev("cod", { op: "turn", session: "s", at: 4, harness: "claude" }, 4),
      await ev("cla", { op: "task.update", task: a.seq, state: "done" }, 5),
      await ev("cod", { op: "task.update", task: b.seq, state: "done" }, 6),
    ];
    expect(scoresOf(outcomesOf(fold(log, roster), log)).map((s) => [s.harness, s.tasks])).toEqual([["claude", 2]]);
  });

  test("Claude's per-turn cost and tokens come from the usage since the last result, not the session's running total", () => {
    const row = {
      type: "result",
      total_cost_usd: 0.0042,
      usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 15246, cache_creation_input_tokens: 11836 },
      model_usage_since_last_result: { "claude-haiku-5-5": { inputTokens: 2, outputTokens: 3, cacheReadInputTokens: 15246, cacheCreationInputTokens: 11836, costUSD: 0.0025 } },
    };
    expect(usageOf(row)).toEqual({ cost: 0.0025, tokens: 27_087 });
    expect(usageOf({ type: "result", usage: { input_tokens: 10, output_tokens: 5 } })).toEqual({ tokens: 15 });
    expect(usageOf({ type: "result" })).toBeUndefined();
  });
});

const score = (harness: string, area: string, firstPass: number | null, reviewed: number): Score => ({
  harness,
  area,
  tasks: reviewed,
  reviewed,
  firstPass,
  rounds: 1,
  ms: 60_000,
  cost: null,
  tokens: null,
});

describe("kiwi task who gives outcomes as a reason", () => {
  test("the task's areas list each harness's first-review rate, best first", () => {
    const scores = [score("claude", "src/relay", 0.61, 18), score("codex", "src/relay", 0.82, 11), score("codex", "docs", 1, 2)];
    expect(outcomesLine(scores, ["src/relay", "docs"])).toBe("by outcomes in src/relay: codex passes first review 82% (11 reviewed), claude passes first review 61% (18 reviewed)");
    expect(outcomesLine(scores, ["docs"])).toBe("");
  });
});
