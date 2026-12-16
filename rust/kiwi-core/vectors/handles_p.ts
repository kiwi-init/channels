// Writes handles_p.json: what the TypeScript handle generator answers for seeded picks
// (`seededPick`) and for the pick-driven fallbacks (`freeHandle`). tests/handles_p_vectors.rs
// reads it and must answer the same for every case.
// Run from the repo root: bun rust/kiwi-core/vectors/handles_p.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { freeHandle, seededPick } from "../../../packages/core/src/handles.ts";

const seeds = ["key-a", "key-b", "key-c", "", "héllo-🦊", "the same seed", "a".repeat(200), "Zoë"];
const ns = [1, 3, 7, 66, 100, 1000];

const picks = seeds.flatMap((seed) =>
  ns.map((n) => {
    const pick = seededPick(seed);
    return { seed, n, out: Array.from({ length: 40 }, () => pick(n)) };
  }),
);

// A seeded handle, then the same seed again with that handle taken, grown over 12 offers.
const handles = seeds.map((seed) => {
  const members: { name: string }[] = [];
  const offers: string[] = [];
  for (let i = 0; i < 12; i++) {
    const h = freeHandle(members, seededPick(seed));
    offers.push(h);
    members.push({ name: h });
  }
  return { seed, offers };
});

// Pick-driven cases: a constant pick, a constant pick over taken names, and a scripted one.
const constant = freeHandle([], () => 0);
const takenFirst = freeHandle([{ name: "Gentle-Otter" }], () => 0);
const numbered = freeHandle([{ name: "gentle-otter" }], () => 0);
const reserved = freeHandle([{ name: "gentle-otter" }, { name: "gentle-otter-2" }], () => 0);
const script = [0, 0, 0, 0, 1, 1];
const scripted = freeHandle([{ name: "Gentle-Otter" }], () => script.shift() ?? 0);

writeFileSync(
  join(import.meta.dir, "handles_p.json"),
  JSON.stringify({ picks, handles, constant, takenFirst, numbered, reserved, scripted }, null, 1) + "\n",
);
