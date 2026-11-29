import { expect, test } from "bun:test";
import { unchanged, watcher, type Reads } from "../packages/core/src/state/reads.ts";

interface State {
  tasks: Map<number, { title: string }>;
  trust: Map<number, string>;
  members: Map<string, { display: string }>;
  github: { prs: Map<string, { state: string }>; runsSince: number };
  lead: string | null;
}

const state = (): State => ({
  tasks: new Map([
    [1, { title: "one" }],
    [2, { title: "two" }],
  ]),
  trust: new Map([[1, "ok"]]),
  members: new Map([["win", { display: "Win" }]]),
  github: { prs: new Map([["a/b#1", { state: "open" }]]), runsSince: 0 },
  lead: "win",
});

const read = <T>(s: State, run: (seen: State) => T, unwatched: ReadonlySet<string> = new Set()): { reads: Reads; got: T } => {
  const reads: Reads = [];
  return { reads, got: run(watcher(s, unwatched)(reads)) };
};

test("a watched state answers like the state it watches", () => {
  const s = state();
  const { got } = read(s, (seen) => [seen.tasks.get(1)?.title, seen.tasks.has(3), seen.tasks.size, [...seen.trust.keys()], seen.github.prs.get("a/b#1")?.state, seen.lead, Object.keys(seen)]);
  expect(got).toEqual(["one", false, 2, [1], "open", "win", Object.keys(s)]);
});

test("reads hold while every value read is the same, whatever else changes", () => {
  const s = state();
  const { reads } = read(s, (seen) => [seen.tasks.get(1), seen.trust.has(9), seen.lead]);
  expect(unchanged(s, reads)).toBe(true);
  expect(unchanged({ ...s, tasks: new Map([...s.tasks, [3, { title: "three" }]]), members: new Map() }, reads)).toBe(true);
  expect(unchanged({ ...s, tasks: new Map([[1, { title: "one" }]]) }, reads)).toBe(false);
  expect(unchanged({ ...s, trust: new Map([[9, "ok"]]) }, reads)).toBe(false);
  expect(unchanged({ ...s, lead: null }, reads)).toBe(false);
});

test("walking a whole map holds only while the map is the same one", () => {
  const s = state();
  const walked = [
    read(s, (seen) => [...seen.tasks.values()]),
    read(s, (seen) => seen.tasks.size),
    read(s, (seen) => {
      for (const entry of seen.tasks) return entry;
      return undefined;
    }),
  ];
  for (const { reads } of walked) {
    expect(unchanged(s, reads)).toBe(true);
    expect(unchanged({ ...s, tasks: new Map(s.tasks) }, reads)).toBe(false);
  }
});

test("a field that is not a map holds while it is the same value", () => {
  const s = state();
  const { reads } = read(s, (seen) => [seen.github.prs.get("a/b#1"), seen.github.runsSince]);
  expect(unchanged({ ...s, tasks: new Map() }, reads)).toBe(true);
  expect(unchanged({ ...s, github: { ...s.github } }, reads)).toBe(false);
});

test("an unwatched field is read without a record", () => {
  const s = state();
  const { reads, got } = read(s, (seen) => seen.members.get("win")?.display, new Set(["members"]));
  expect(got).toBe("Win");
  expect(reads).toEqual([]);
});

test("a copy of a watched state reads each plain field, and its maps stay watched", () => {
  const s = state();
  const { reads, got } = read(s, (seen) => ({ ...seen }).tasks.get(1)?.title);
  expect(got).toBe("one");
  expect(unchanged({ ...s, trust: new Map() }, reads)).toBe(true);
  expect(unchanged({ ...s, lead: null }, reads)).toBe(false);
  expect(unchanged({ ...s, tasks: new Map([[1, { title: "one" }]]) }, reads)).toBe(false);
});

test("one watcher records each build into its own list", () => {
  const s = state();
  const watch = watcher(s, new Set());
  const first: Reads = [];
  const second: Reads = [];
  watch(first).tasks.get(1);
  watch(second).tasks.get(2);
  expect(unchanged({ ...s, tasks: new Map([[1, s.tasks.get(1)!]]) }, first)).toBe(true);
  expect(unchanged({ ...s, tasks: new Map([[1, s.tasks.get(1)!]]) }, second)).toBe(false);
});
