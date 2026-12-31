import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Case, casesIn, type FileRun, isRed, judge, type Known, type Outcome, wantsRepeat } from "../scripts/parity-rule.ts";
import { KNOWN } from "./parity-known.ts";

const cases = (all: Record<string, Outcome>): Case[] => Object.entries(all).map(([name, outcome]) => ({ name, outcome, message: outcome === "failed" ? `${name} broke` : "" }));
const run = (ts: Record<string, Outcome>, rust: Record<string, Outcome>, again?: Record<string, Outcome>): FileRun => ({
  file: "a.test.ts",
  ts: cases(ts),
  rust: cases(rust),
  rustAgain: again ? cases(again) : null,
});
const listed: Known = { file: "a.test.ts", test: "one", wrong: "test", why: "it asks for old words" };

describe("the rule of the Rust parity check", () => {
  test("a test that passes on both sides is green", () => {
    const v = judge([run({ one: "passed" }, { one: "passed" })], [], []);
    expect(isRed(v)).toBe(false);
    expect([v.tsPassed, v.rustPassed]).toEqual([1, 1]);
  });

  test("a test that isn't on the list and fails twice on Rust is red, with what it said", () => {
    const v = judge([run({ one: "passed" }, { one: "failed" }, { one: "failed" })], [], []);
    expect(isRed(v)).toBe(true);
    expect(v.unknown).toEqual([{ file: "a.test.ts", test: "one", message: "one broke" }]);
  });

  test("a test that fails once and passes the second time is told, not red", () => {
    const v = judge([run({ one: "passed" }, { one: "failed" }, { one: "passed" })], [], []);
    expect(isRed(v)).toBe(false);
    expect(v.onlyOnce.map((d) => d.test)).toEqual(["one"]);
  });

  test("another test that fails only in the second run is not red", () => {
    const v = judge([run({ one: "passed", two: "passed" }, { one: "failed", two: "passed" }, { one: "passed", two: "failed" })], [], []);
    expect(isRed(v)).toBe(false);
  });

  test("a listed test that fails is green and stays in the report", () => {
    const v = judge([run({ one: "passed" }, { one: "failed" })], [listed], []);
    expect(isRed(v)).toBe(false);
    expect(v.known).toEqual([{ ...listed, message: "one broke" }]);
  });

  test("a listed test that passes again is told, so the list gets shorter", () => {
    const v = judge([run({ one: "passed" }, { one: "passed" })], [listed], []);
    expect(isRed(v)).toBe(false);
    expect(v.passesAgain).toEqual([listed]);
  });

  test("a listed test that was renamed or is skipped is told", () => {
    expect(judge([run({ two: "passed" }, { two: "passed" })], [listed], []).gone).toEqual([listed]);
    expect(judge([run({ one: "passed" }, { one: "skipped" })], [listed], []).gone).toEqual([listed]);
    expect(judge([run({ one: "skipped" }, { one: "skipped" })], [listed], []).gone).toEqual([listed]);
  });

  test("a test that runs only on Rust and fails there is red, unless it is listed", () => {
    const only = run({ one: "skipped" }, { one: "failed" }, { one: "failed" });
    expect(isRed(judge([only], [], []))).toBe(true);
    expect(wantsRepeat(only, [])).toBe(true);
    const v = judge([only], [listed], []);
    expect([isRed(v), v.known.length, v.gone.length, v.tsPassed]).toEqual([false, 1, 0, 0]);
    expect(judge([run({ one: "skipped" }, { one: "passed" })], [listed], []).passesAgain).toEqual([listed]);
    expect(isRed(judge([run({}, { one: "failed" }, { one: "failed" })], [], []))).toBe(true);
  });

  test("a listed test of a file that didn't run says nothing about the list", () => {
    const v = judge([run({ one: "passed" }, { one: "passed" })], [{ ...listed, file: "b.test.ts" }], []);
    expect([v.gone, v.passesAgain]).toEqual([[], []]);
  });

  test("an entry covers only its own test", () => {
    const v = judge([run({ one: "passed", two: "passed" }, { one: "failed", two: "failed" }, { one: "failed", two: "failed" })], [listed], []);
    expect(v.unknown.map((d) => d.test)).toEqual(["two"]);
  });

  test("a test that is missing from the Rust run counts as failed", () => {
    const v = judge([run({ one: "passed" }, {}, {})], [], []);
    expect(isRed(v)).toBe(true);
    expect(v.unknown[0]?.message).toContain("says nothing about this test");
  });

  test("a test that skips itself on Rust is left out and not counted", () => {
    const v = judge([run({ one: "passed" }, { one: "skipped" })], [], []);
    expect(isRed(v)).toBe(false);
    expect([v.tsPassed, v.leftOut.length]).toEqual([0, 1]);
  });

  test("a test that fails on TypeScript is told and not compared, listed or not", () => {
    const v = judge([run({ one: "failed" }, { one: "failed" })], [listed], []);
    expect(isRed(v)).toBe(false);
    expect(v.failsOnTs.map((d) => d.test)).toEqual(["one"]);
    expect([v.gone, v.passesAgain]).toEqual([[], []]);
  });

  test("a file that gave no result on TypeScript is red", () => {
    const v = judge([run({}, { one: "passed" })], [listed], []);
    expect(isRed(v)).toBe(true);
    expect(v.unmeasured).toEqual(["a.test.ts"]);
    expect(v.gone).toEqual([]);
  });

  test("a call of the app that Rust doesn't answer is red", () => {
    const answered = { args: ["up"], verdict: "answered", said: "" } as const;
    const refused = { args: ["doctor"], verdict: "refused", said: "error: unexpected argument" } as const;
    expect(isRed(judge([], [], [answered]))).toBe(false);
    expect(judge([], [], [answered, refused]).refused).toEqual([refused]);
    expect(isRed(judge([], [], [refused]))).toBe(true);
    expect(isRed(judge([], [], [{ ...refused, verdict: "not yet" }]))).toBe(true);
  });

  test("two tests with one name pass only together", () => {
    const twice: FileRun = { file: "a.test.ts", ts: cases({ one: "passed" }), rust: [...cases({ one: "failed" }), ...cases({ one: "passed" })], rustAgain: null };
    expect(isRed(judge([twice], [], []))).toBe(true);
  });

  test("a file runs a second time only for a failure that isn't listed", () => {
    expect(wantsRepeat(run({ one: "passed" }, { one: "failed" }), [])).toBe(true);
    expect(wantsRepeat(run({ one: "passed" }, { one: "failed" }), [listed])).toBe(false);
    expect(wantsRepeat(run({ one: "passed" }, { one: "passed" }), [])).toBe(false);
    expect(wantsRepeat(run({ one: "failed" }, { one: "failed" }), [])).toBe(false);
  });
});

test("Bun's report is read with its names as they are written in the test", () => {
  const xml = `<testsuites><testsuite name="a.test.ts">
    <testcase name="the owner&apos;s &quot;a &lt; b&quot;" classname="a &amp; b" time="0.1" />
    <testcase name="alone" classname=""><failure type="AssertionError" message="Expected: 1&#10;Received: 2">at a.test.ts:3</failure></testcase>
    <testcase name="short"><failure type="AssertionError" message="no" /></testcase>
    <testcase name="later"><skipped /></testcase>
  </testsuite></testsuites>`;
  expect(casesIn(xml)).toEqual([
    { name: `a & b > the owner's "a < b"`, outcome: "passed", message: "" },
    { name: "alone", outcome: "failed", message: "Expected: 1\nReceived: 2\nat a.test.ts:3" },
    { name: "short", outcome: "failed", message: "no" },
    { name: "later", outcome: "skipped", message: "" },
  ]);
});

test("every known difference names a file that is there, says why in one line, and stands once", () => {
  for (const k of KNOWN) {
    expect(existsSync(join(import.meta.dir, k.file))).toBe(true);
    expect(k.why).toMatch(/^\S.{10,160}\.$/);
  }
  expect(new Set(KNOWN.map((k) => `${k.file} ${k.test}`)).size).toBe(KNOWN.length);
});
