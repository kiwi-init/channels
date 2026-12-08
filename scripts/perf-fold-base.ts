import { readFileSync } from "node:fs";
import { fold } from "@kiwi/core/state/fold.ts";
import { nextExpiry } from "@kiwi/core/state/expiry.ts";
import type { FoldBase } from "@kiwi/core/state/types.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { Roster } from "@kiwi/core/state.ts";

const [cache] = process.argv.slice(2);
if (!cache) {
  console.log(`Times one fold over a channel cache copied to scratch (its .base and the messages after it), the fold a session runs on a cache miss.
Prints the median CPU of 9 folds, then the CPU of nextExpiry, which a session checks before it reuses a fold.

  bun scripts/perf-fold-base.ts <copy of cache/ROOM.jsonl>`);
  process.exit(2);
}

const cpuMs = (run: () => unknown): number => {
  const was = process.cpuUsage();
  run();
  const d = process.cpuUsage(was);
  return (d.user + d.system) / 1000;
};

const base = JSON.parse(readFileSync(`${cache}.base`, "utf8")) as FoldBase;
const messages = readFileSync(cache, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Message);
const roster = base.members.map((m) => ({ name: m.name, pk: `pk-${m.name}`, role: m.role, active: true, kind: "agent" })) as unknown as Roster;
const now = Date.now();
console.log(`${(JSON.stringify(base).length / 1048576).toFixed(1)} MB base (n=${base.n}), ${messages.length} messages after it`);
const folds = Array.from({ length: 9 }, () => cpuMs(() => fold(messages, roster, now, null, null, base))).sort((a, b) => a - b);
console.log(`fold: median ${folds[4]!.toFixed(0)} ms CPU (${folds[0]!.toFixed(0)} to ${folds[8]!.toFixed(0)} ms over 9)`);
const state = fold(messages, roster, now, null, null, base);
console.log(`nextExpiry: ${cpuMs(() => nextExpiry(state, now)).toFixed(2)} ms CPU`);
