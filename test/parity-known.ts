import type { Known } from "../scripts/parity-rule.ts";

export const KNOWN: readonly Known[] = [
  {
    file: "budget-snapshot.test.ts",
    test: "a fresh agent's cold start with the owner's snapshot > after: the snapshot and the tail past it",
    wrong: "program",
    why: "A cold start with its daemon makes 8 requests where 7 are allowed: Rust reads the member list twice.",
  },
  {
    file: "cache-trim.test.ts",
    test: "a long cache is trimmed to its newest messages above a local fold base, and the channel folds the same from it",
    wrong: "test",
    why: "Rust trims only at every 500th message (#3605), so it keeps more than the 320 the test allows.",
  },
  {
    file: "headless-e2e.test.ts",
    test: "v2 headless lifecycle e2e harness > T705: kiwi end waits for the agent's turn to end before it stops it",
    wrong: "test",
    why: "Rust also says where the ended agent's commits are; the test expects only the first line.",
  },
  {
    file: "headless-reach.test.ts",
    test: "T123: headless agents report reach and live activity > a harness out of quota says so in its activity, with the harness it runs, so the app can show why (T686)",
    wrong: "test",
    why: "Rust shows a fixed phrase for a used-up quota on purpose, not the harness's own words.",
  },
  {
    file: "leave-gone-relay.test.ts",
    test: "one connection is enough to keep the channel, even when every later one fails",
    wrong: "test",
    why: "The test's relay should take one connection only, but in CI a second one gets through and its 302 is what Rust reports.",
  },
  {
    file: "old-task-words.test.ts",
    test: "a task older than what is kept of its thread says later words may be missing, and the command it names shows them",
    wrong: "test",
    why: "Rust still has the words the test expects to be gone, because it trims only at every 500th message (#3605).",
  },
  {
    file: "wake-yourself.test.ts",
    test: "Antigravity CLI keeps its own listener running outside tmux, and binds its pane inside tmux > outside tmux, join stays as the listener, kiwi wake reports it while armed, and Stop continues until `kiwi join` runs again; inside tmux, join records the pane and exits",
    wrong: "test",
    why: "The test's tmux names no server, so Kiwi can't type into the pane, and since #3797 Rust says so.",
  },
];
