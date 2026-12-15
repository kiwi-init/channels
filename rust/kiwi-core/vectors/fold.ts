// Rewrites fold.json.gz with the channel state TypeScript folds from each recorded case in
// it. tests/fold_vectors.rs folds the same inputs in Rust and must get
// the same state. Run from the repo root: bun rust/kiwi-core/vectors/fold.ts
//
// fold.json.gz holds real fold() inputs recorded from the TS test suite (one entry per
// distinct input, at most 60 per test file, each under 20 KB). To record afresh, wrap fold()
// in packages/core/src/state/fold.ts to append its arguments as JSON lines, run the tests
// that call fold, then dedupe (see PORTING.md).
import { fold } from "../../../packages/core/src/state/fold.ts";

type Case = { state?: unknown; error?: string; test: string; messages: never[]; roster: never; now: number; roomsFloor: never; guardFloor: never };

const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];
const out: string[] = [];
let failed = 0;
for (const { state: _s, error: _e, ...c } of cases) {
  try {
    out.push(json({ ...c, state: fold(structuredClone(c.messages), c.roster, c.now, c.roomsFloor, c.guardFloor) }));
  } catch (e) {
    failed++;
    out.push(json({ ...c, error: String(e) }));
  }
}
await Bun.write(new URL("fold.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(`[${out.join(",")}]`), { level: 9 }));
console.log(`folded ${cases.length} cases, ${failed} threw`);
