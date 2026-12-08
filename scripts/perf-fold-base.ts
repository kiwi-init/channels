import { readFileSync } from "node:fs";
import { fold } from "@kiwi/core/state/fold.ts";
import type { FoldBase } from "@kiwi/core/state/types.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { Roster } from "@kiwi/core/state.ts";

const [cache] = process.argv.slice(2);
if (!cache) {
  console.log(`Times fold over a channel cache copied to scratch: its .base and the messages after it.

  bun scripts/perf-fold-base.ts <copy of cache/ROOM.jsonl>`);
  process.exit(2);
}

const t = (label: string, run: () => unknown) => {
  const start = performance.now();
  const value = run();
  console.log(`${label}: ${(performance.now() - start).toFixed(1)} ms`);
  return value;
};

const baseText = readFileSync(`${cache}.base`, "utf8");
const base = t(`parse base (${(baseText.length / 1048576).toFixed(1)} MB)`, () => JSON.parse(baseText)) as FoldBase;
const messages = readFileSync(cache, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Message);
const roster: Roster = base.members.map((m) => ({ name: m.name, pk: `pk-${m.name}`, role: m.role, active: true, kind: "agent" })) as unknown as Roster;
console.log(`${messages.length} messages after the base (n=${base.n})`);
t("structuredClone(base)", () => structuredClone(base));
const times = Array.from({ length: 9 }, () => {
  const start = performance.now();
  fold(messages, roster, Date.now(), null, null, base);
  return performance.now() - start;
}).sort((a, b) => a - b);
const median = times[4]!;
console.log(`fold from base: median ${median.toFixed(0)} ms of 9 (${times[0]!.toFixed(0)} to ${times[8]!.toFixed(0)} ms)`);
console.log(`hook prompt + hook stop: ${(8 * median).toFixed(0)} ms at 3 + 5 folds, ${(2 * median).toFixed(0)} ms at 1 + 1`);
