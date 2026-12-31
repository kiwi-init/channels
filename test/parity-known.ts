import type { Known } from "../scripts/parity-rule.ts";

export const KNOWN: readonly Known[] = [
  {
    file: "budget-snapshot.test.ts",
    test: "a fresh agent's cold start with the owner's snapshot > after: the snapshot and the tail past it",
    wrong: "program",
    why: "A cold start with its daemon makes 8 requests where 7 are allowed: Rust reads the member list twice.",
  },
];
