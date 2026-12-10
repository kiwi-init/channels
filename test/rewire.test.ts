import { describe, expect, test } from "bun:test";
import { outcomesLine, suggest, type Score } from "@kiwi/core/outcomes.ts";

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

describe("the routing board suggests a rewire only when outcomes say so", () => {
  const scores = [score("codex", "src/relay", 0.82, 11), score("claude", "src/relay", 0.61, 18), score("claude", "ui", 0.9, 9), score("codex", "ui", 0.8, 6)];

  test("a role whose harness passes first review clearly less often in an area gets the better one", () => {
    expect(suggest(scores, new Map([["coder", { harness: "claude" }]]))).toEqual([
      { role: "coder", area: "src/relay", from: "claude", to: "codex", better: 0.82, worse: 0.61, n: 11 },
      { role: "default", area: "src/relay", from: "claude", to: "codex", better: 0.82, worse: 0.61, n: 11 },
    ]);
  });

  test("a harness that's clearly worse in another area isn't suggested, so a tap never flips back", () => {
    const mixed = [...scores, score("codex", "desktop", 0.5, 8), score("claude", "desktop", 0.9, 8)];
    expect(suggest(mixed, new Map([["default", { harness: "claude" }]]))).toEqual([]);
    expect(suggest(scores, new Map([["default", { harness: "codex" }]]))).toEqual([]);
  });

  test("too few reviews or a small gap suggests nothing", () => {
    expect(suggest([score("codex", "a", 1, 4), score("claude", "a", 0, 20)], new Map())).toEqual([]);
    expect(suggest([score("codex", "a", 0.7, 9), score("claude", "a", 0.6, 9)], new Map())).toEqual([]);
  });
});

describe("kiwi task who gives outcomes as a reason", () => {
  test("the task's areas list each harness's first-review rate, best first", () => {
    const scores = [score("claude", "src/relay", 0.61, 18), score("codex", "src/relay", 0.82, 11), score("codex", "docs", 1, 2)];
    expect(outcomesLine(scores, ["src/relay", "docs"])).toBe("by outcomes in src/relay: codex passes first review 82% (11 reviewed), claude passes first review 61% (18 reviewed)");
    expect(outcomesLine(scores, ["docs"])).toBe("");
  });
});
