import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AppCall,
  type Case,
  casesIn,
  comparedNothing,
  type FileRun,
  isRed,
  judge,
  type Known,
  measure,
  type Outcome,
  readRun,
  type Run,
  verdictOf,
  type Verdict,
  wantsRepeat,
  wholeNumber,
} from "../scripts/parity-rule.ts";
import { spawnOwnedSync } from "./owned.ts";
import { KNOWN } from "./parity-known.ts";

type Said = [name: string, outcome: Outcome][];

const cases = (all: Said): Case[] => all.map(([name, outcome], i) => ({ name, outcome, message: outcome === "failed" ? `${name} broke at ${i}` : "" }));
const measured = (...all: Said): Run => ({ kind: "measured", cases: cases(all) });
const stopped: Run = { kind: "unmeasured", why: "it was stopped by SIGKILL" };
const run = (ts: Run, rust: Run, rustAgain: Run | null = null): FileRun => ({ file: "a.test.ts", ts, rust, rustAgain });
const fine: FileRun = { file: "z.test.ts", ts: measured(["fine", "passed"]), rust: measured(["fine", "passed"]), rustAgain: null };
const listed: Known = { file: "a.test.ts", test: "one", wrong: "test", why: "it asks for old words" };

const check = (one: FileRun, known: readonly Known[] = [], calls: readonly AppCall[] = []): Verdict => judge({ files: ["a.test.ts", "z.test.ts"], whole: false, runs: [one, fine], known, calls });

const passed = measured(["one", "passed"]);
const failed = measured(["one", "failed"]);
const skipped = measured(["one", "skipped"]);
const absent = measured(["two", "passed"]);

describe("the rule of the Rust parity check", () => {
  test("a test that passes on both sides is green", () => {
    const v = check(run(passed, passed));
    expect(isRed(v)).toBe(false);
    expect([v.tsPassed, v.rustPassed]).toEqual([2, 2]);
  });

  test("a test that isn't on the list and fails twice on Rust is red, with what it said", () => {
    const v = check(run(passed, failed, failed));
    expect(isRed(v)).toBe(true);
    expect(v.unknown).toEqual([{ file: "a.test.ts", test: "one", message: "one broke at 0" }]);
  });

  test("a listed test that fails is green and stays in the report", () => {
    const v = check(run(passed, failed), [listed]);
    expect(isRed(v)).toBe(false);
    expect(v.known).toEqual([{ ...listed, message: "one broke at 0", first: "failed", second: "not run" }]);
  });

  test("a listed test that passes again is told, so the list gets shorter", () => {
    const v = check(run(passed, passed), [listed]);
    expect(isRed(v)).toBe(false);
    expect(v.passesAgain).toEqual([listed]);
  });

  test("a listed test that fails in one of two runs is still a known difference", () => {
    for (const both of [run(passed, failed, passed), run(passed, passed, failed)]) {
      const v = check(both, [listed]);
      expect([isRed(v), v.known.length, v.passesAgain.length, v.onlyOnce.length]).toEqual([false, 1, 0, 0]);
    }
    expect(check(run(passed, passed, failed), [listed]).known[0]).toMatchObject({ first: "passed", second: "failed" });
  });

  test("a listed test that was renamed or is skipped is told", () => {
    expect(check(run(absent, absent), [listed]).gone).toEqual([listed]);
    expect(check(run(passed, skipped), [listed]).gone).toEqual([listed]);
    expect(check(run(skipped, skipped), [listed]).gone).toEqual([listed]);
  });

  test("a listed file that isn't compared is told in a whole run only", () => {
    const elsewhere = { ...listed, file: "b.test.ts" };
    const v = check(run(passed, passed), [elsewhere]);
    expect([v.gone, v.passesAgain]).toEqual([[], []]);
    expect(judge({ files: ["z.test.ts"], whole: true, runs: [fine], known: [elsewhere], calls: [] }).gone).toEqual([elsewhere]);
  });

  test("a test that runs only on Rust and fails there is red, unless it is listed", () => {
    const only = run(skipped, failed, failed);
    expect(isRed(check(only))).toBe(true);
    expect(wantsRepeat(only, [])).toBe(true);
    const v = check(only, [listed]);
    expect([isRed(v), v.known.length, v.gone.length]).toEqual([false, 1, 0]);
    expect(check(run(skipped, passed), [listed]).passesAgain).toEqual([listed]);
    expect(isRed(check(run(absent, measured(["two", "passed"], ["one", "failed"]), measured(["two", "passed"], ["one", "failed"]))))).toBe(true);
  });

  test("an entry covers only its own test in its own file", () => {
    const both = measured(["one", "failed"], ["two", "failed"]);
    const v = check(run(measured(["one", "passed"], ["two", "passed"]), both, both), [listed]);
    expect(v.unknown.map((d) => d.test)).toEqual(["two"]);
    expect(isRed(check(run(passed, failed, failed), [{ ...listed, file: "b.test.ts" }]))).toBe(true);
  });

  test("a test that is missing from the Rust run is red, also when it is listed", () => {
    const missing = run(measured(["one", "passed"], ["two", "passed"]), absent, absent);
    for (const known of [[], [listed]]) {
      expect(wantsRepeat(missing, known)).toBe(true);
      const v = check(missing, known);
      expect([isRed(v), v.known.length]).toEqual([true, 0]);
      expect(v.unknown[0]?.message).toContain("says nothing about this test");
    }
  });

  test("a test that skips itself on Rust is left out and not counted", () => {
    const v = check(run(passed, skipped));
    expect(isRed(v)).toBe(false);
    expect([v.tsPassed, v.leftOut.length]).toEqual([1, 1]);
  });

  test("a test that fails on TypeScript is told and not compared, listed or not", () => {
    const v = check(run(failed, failed), [listed]);
    expect(isRed(v)).toBe(false);
    expect(v.failsOnTs.map((d) => d.test)).toEqual(["one"]);
    expect([v.gone, v.passesAgain]).toEqual([[], []]);
  });

  test("a file runs again only for a failure that isn't listed", () => {
    expect(wantsRepeat(run(passed, failed), [])).toBe(true);
    expect(wantsRepeat(run(passed, failed), [listed])).toBe(false);
    expect(wantsRepeat(run(passed, passed), [])).toBe(false);
    expect(wantsRepeat(run(failed, failed), [])).toBe(false);
  });
});

describe("a difference in one of two Rust runs is told and not red", () => {
  const ts = measured(["one", "passed"], ["two", "passed"]);

  test("in both directions, with what each run said", () => {
    const v = check(run(ts, measured(["one", "failed"], ["two", "passed"]), measured(["one", "passed"], ["two", "failed"])));
    expect(isRed(v)).toBe(false);
    expect(v.onlyOnce.map((d) => [d.test, d.first, d.second, d.message])).toEqual([
      ["one", "failed", "passed", "one broke at 0"],
      ["two", "passed", "failed", "two broke at 1"],
    ]);
  });

  test("a second run that skipped the test or didn't have it isn't called a pass", () => {
    expect(check(run(passed, failed, skipped)).onlyOnce.map((d) => [d.first, d.second])).toEqual([["failed", "skipped"]]);
    const v = check(run(absent, measured(["two", "passed"], ["one", "failed"]), absent));
    expect([isRed(v), v.onlyOnce.map((d) => [d.first, d.second])]).toEqual([false, [["failed", "missing"]]]);
  });
});

describe("only a complete result counts", () => {
  test("a file without one is red on either side, in the repeat too, and also when it is listed", () => {
    for (const one of [run(stopped, passed), run(passed, stopped), run(passed, failed, stopped)]) {
      const v = check(one, [listed]);
      expect([isRed(v), v.known.length, v.gone.length]).toEqual([true, 0, 0]);
      expect(v.unmeasured.map((u) => u.file)).toEqual(["a.test.ts"]);
      expect(v.unmeasured[0]?.why).toContain("SIGKILL");
    }
  });

  test("a chosen file that never ran is red", () => {
    const v = judge({ files: ["a.test.ts", "z.test.ts"], whole: false, runs: [fine], known: [], calls: [] });
    expect([isRed(v), v.unmeasured]).toEqual([true, [{ file: "a.test.ts", why: "it never ran" }]]);
  });

  test("a run that compared nothing is red", () => {
    const v = judge({ files: ["a.test.ts"], whole: false, runs: [run(skipped, skipped)], known: [], calls: [] });
    expect([isRed(v), comparedNothing(v)]).toEqual([true, true]);
    const never = run(measured(["one", "passed"], ["two", "skipped"]), measured(["two", "skipped"]), measured(["one", "skipped"], ["two", "skipped"]));
    const alone = judge({ files: ["a.test.ts"], whole: false, runs: [never], known: [], calls: [] });
    expect([isRed(alone), alone.compared, alone.onlyOnce.map((d) => [d.first, d.second])]).toEqual([true, 0, [["missing", "skipped"]]]);
    expect(isRed(check(never))).toBe(false);
    expect(isRed(judge({ files: [], whole: true, runs: [], known: [], calls: [] }))).toBe(true);
  });

  const report = (declared: number, ...tests: string[]) => `<testsuites name="bun test" tests="${declared}">${tests.join("")}</testsuites>\n`;
  const pass = `<testcase name="one" />`;
  const fail = `<testcase name="two"><failure message="no" /></testcase>`;
  const why = (r: Run) => (r.kind === "unmeasured" ? r.why : "measured");

  test("a finished run is measured, with failed tests or without", () => {
    expect(readRun({ xml: report(1, pass), code: 0, signal: null })).toEqual(measured(["one", "passed"]));
    expect(readRun({ xml: report(2, pass, fail), code: 1, signal: null }).kind).toBe("measured");
  });

  test("a stopped, cut off or unexplained run isn't", () => {
    const whole = report(1, pass);
    expect(why(readRun({ xml: whole, code: null, signal: "SIGKILL" }))).toContain("SIGKILL");
    expect(why(readRun({ xml: whole, code: null, signal: null, error: "ENOENT" }))).toContain("ENOENT");
    expect(why(readRun({ xml: null, code: 1, signal: null }))).toContain("no report");
    expect(why(readRun({ xml: whole.slice(0, -6), code: 0, signal: null }))).toContain("cut off");
    expect(why(readRun({ xml: report(2, pass), code: 0, signal: null }))).toContain("1 of 2");
    expect(why(readRun({ xml: report(0), code: 0, signal: null }))).toBe("no test ran");
    expect(why(readRun({ xml: whole, code: 1, signal: null }))).toContain("no failed test");
    expect(why(readRun({ xml: report(1, fail), code: 0, signal: null }))).toContain("exit 0");
  });

  test("it is tried once more, and no more than that", async () => {
    const tries: boolean[] = [];
    const answers = (...all: Run[]) => measure(async (again) => (tries.push(again), all[tries.length - 1] ?? passed));
    expect(await answers(passed)).toEqual(passed);
    expect(tries.splice(0)).toEqual([false]);
    expect(await answers(stopped, failed)).toEqual(failed);
    expect(tries.splice(0)).toEqual([false, true]);
    expect(why(await answers(stopped, stopped, passed))).toContain("the second time");
    expect(tries).toEqual([false, true]);
  });

  test("a number that isn't one stops the script", () => {
    expect(wholeNumber("jobs", "3")).toBe(3);
    for (const bad of ["junk", "0", "-1", "1.5", "", "3x"]) expect(() => wholeNumber("jobs", bad)).toThrow("--jobs");
  });
});

describe("two tests of one name", () => {
  const two = (a: Outcome, b: Outcome) => measured(["one", a], ["one", b]);

  test("are compared in their order", () => {
    const v = check(run(two("passed", "failed"), two("failed", "failed"), two("failed", "failed")));
    expect([isRed(v), v.unknown.map((d) => d.test)]).toEqual([true, ["one (no. 1 of this name)"]]);
    expect(isRed(check(run(two("failed", "passed"), two("failed", "passed"))))).toBe(false);
  });

  test("are both missed when one is gone", () => {
    const v = check(run(two("passed", "passed"), passed, passed));
    expect([isRed(v), v.unknown.map((d) => d.test)]).toEqual([true, ["one (no. 2 of this name)"]]);
  });

  test("need an entry that names which one", () => {
    const one = run(two("passed", "passed"), two("passed", "failed"), two("passed", "failed"));
    const v = check(one, [listed]);
    expect([isRed(v), v.gone]).toEqual([true, [listed]]);
    expect(isRed(check(one, [{ ...listed, test: "one (no. 1 of this name)" }]))).toBe(true);
    expect(isRed(check(one, [{ ...listed, test: "one (no. 2 of this name)" }]))).toBe(false);
  });
});

describe("a call of the app", () => {
  const said = (args: string[], stdout: string, more: Partial<Parameters<typeof verdictOf>[1]> = {}) => verdictOf(args, { stdout, stderr: "", code: 0, signal: null, ...more });

  test("is answered by a reply, also by one that says no", () => {
    expect(said(["daemon", "start"], "").verdict).toBe("answered");
    expect(said(["up", "--json"], `{"seats":[]}\n`).verdict).toBe("answered");
    expect(said(["up", "--json"], "channels: `kiwi up` is now `channels up`\n", { stderr: `{"ok":false,"error":"usage: channels up"}`, code: 1 })).toMatchObject({
      verdict: "answered",
      said: `{"ok":false,"error":"usage: channels up"}`,
    });
  });

  test("fails when it runs out of time, doesn't start or gives no JSON", () => {
    expect(said(["doctor", "--json"], "", { code: null, signal: "SIGTERM", error: "spawnSync ETIMEDOUT" })).toMatchObject({ verdict: "failed", said: "spawnSync ETIMEDOUT" });
    expect(said(["doctor"], "", { code: null, error: "ENOENT" }).verdict).toBe("failed");
    expect(said(["doctor"], "", { code: null, signal: "SIGSEGV" })).toMatchObject({ verdict: "failed", said: "stopped by SIGSEGV" });
    expect(said(["doctor", "--json"], "", { code: 0 }).verdict).toBe("failed");
    expect(said(["doctor", "--json"], `{"cut`, { code: 101 }).verdict).toBe("failed");
  });

  test("without JSON is answered only by a clean exit", () => {
    for (const code of [1, 101]) expect(said(["daemon", "start"], "", { code }).verdict).toBe("failed");
  });

  test("is refused when Rust doesn't know it", () => {
    expect(said(["up", "--new", "--json"], "", { stderr: "error: unexpected argument '--new' found", code: 2 }).verdict).toBe("refused");
    expect(said(["up", "--json"], `{"ok":false,"error":"\\"up\\" isn't in the Rust daemon yet"}`).verdict).toBe("not yet");
  });

  test("is red unless it was answered", () => {
    const call = (verdict: AppCall["verdict"]): AppCall => ({ args: ["up"], verdict, said: "" });
    expect(isRed(check(run(passed, passed), [], [call("answered")]))).toBe(false);
    for (const verdict of ["refused", "not yet", "failed"] as const) {
      const v = check(run(passed, passed), [], [call("answered"), call(verdict)]);
      expect([isRed(v), v.refused]).toEqual([true, [call(verdict)]]);
    }
  });
});

test("the script leaves files that aren't its own alone, also when it can't start", () => {
  const out = mkdtempSync(join(tmpdir(), "kiwi-parity-out-"));
  try {
    mkdirSync(join(out, "junit"));
    const others = [join(out, "junit", "theirs.xml"), join(out, "calls.jsonl")];
    for (const f of others) writeFileSync(f, "theirs");
    for (const wrong of [
      ["--bin", join(out, "nothing")],
      ["--bin", process.execPath, "--only", "no-such-test"],
      ["--bin", process.execPath, "--jobs", "junk"],
    ]) {
      const r = spawnOwnedSync([process.execPath, join(import.meta.dir, "..", "scripts", "rust-parity.ts"), "--out", out, ...wrong], { env: process.env, stdout: "pipe", stderr: "pipe" });
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("rust-parity:");
      expect(others.map((f) => readFileSync(f, "utf8"))).toEqual(["theirs", "theirs"]);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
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
