// Rewrites fold.json.gz with the channel state TypeScript folds from each recorded case in
// it. tests/fold_vectors.rs folds the same inputs in Rust and must get
// the same state. Run from the repo root: bun rust/kiwi-core/vectors/fold.ts
//
// Each case also records a resumed fold: `base` is what fold(first half, ..., keep) hands
// to keep, and `based` is fold(all messages, ..., base), which steps on from that base;
// it is left out when it is the same as `state`.
//
// fold.json.gz holds real fold() inputs recorded from the TS test suite (one entry per
// distinct input, at most 60 per test file, each under 20 KB). To record afresh, wrap fold()
// in packages/core/src/state/fold.ts to append its arguments as JSON lines, run the tests
// that call fold, then dedupe (see PORTING.md).
import { fold } from "../../../packages/core/src/state/fold.ts";

type Case = { state?: unknown; base?: unknown; based?: unknown; error?: string; test: string; messages: never[]; roster: never; now: number; roomsFloor: never; guardFloor: never };

const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];
const out: string[] = [];
let failed = 0;
for (const { state: _s, base: _b, based: _d, error: _e, ...c } of cases) {
  try {
    const state = fold(structuredClone(c.messages), c.roster, c.now, c.roomsFloor, c.guardFloor);
    let base: unknown;
    fold(structuredClone(c.messages.slice(0, Math.floor(c.messages.length / 2))), c.roster, c.now, c.roomsFloor, c.guardFloor, null, (b) => (base = JSON.parse(json(b))));
    const based = fold(structuredClone(c.messages), c.roster, c.now, c.roomsFloor, c.guardFloor, base as never);
    const same = json(based) === json(state);
    out.push(json({ ...c, state, base, ...(same ? {} : { based }) }));
  } catch (e) {
    failed++;
    out.push(json({ ...c, error: String(e) }));
  }
}
await Bun.write(new URL("fold.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(`[${out.join(",")}]`), { level: 9 }));
console.log(`folded ${cases.length} cases, ${failed} threw`);
