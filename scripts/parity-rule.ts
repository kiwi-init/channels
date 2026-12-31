export type Outcome = "passed" | "failed" | "skipped";
export type Case = { name: string; outcome: Outcome; message: string };
export type Measured = { kind: "measured"; cases: Case[] };
export type Unmeasured = { kind: "unmeasured"; why: string };
export type Run = Measured | Unmeasured;
export type Known = { file: string; test: string; wrong: "program" | "test"; why: string };
export type Difference = { file: string; test: string; message: string };
export type Once = Difference & { first: Seen; second: Seen };
export type AppCall = { args: readonly string[]; verdict: "answered" | "refused" | "not yet" | "failed"; said: string };
export type FileRun = { file: string; ts: Run; rust: Run; rustAgain: Run | null };
export type Input = { files: readonly string[]; whole: boolean; runs: readonly FileRun[]; known: readonly Known[]; calls: readonly AppCall[] };

type Seen = Outcome | "missing";

export type Verdict = {
  compared: number;
  tsPassed: number;
  rustPassed: number;
  unknown: Difference[];
  onlyOnce: Once[];
  known: (Known & { message: string; first: Seen; second: Seen | "not run" })[];
  passesAgain: Known[];
  gone: Known[];
  leftOut: { file: string; test: string }[];
  failsOnTs: Difference[];
  unmeasured: { file: string; why: string }[];
  refused: AppCall[];
};

const MISSING = "the Rust run says nothing about this test";

const unescape = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#10;/g, "\n")
    .replace(/&amp;/g, "&");

export function casesIn(xml: string): Case[] {
  return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, attrs = "", body = ""]) => {
    const attr = (key: string): string => unescape(new RegExp(`\\b${key}="([^"]*)"`).exec(attrs)?.[1] ?? "");
    const fail = /<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    const said = fail ? `${/message="([^"]*)"/.exec(fail[1] ?? "")?.[1] ?? ""}\n${fail[2] ?? ""}` : "";
    return {
      name: [attr("classname"), attr("name")].filter(Boolean).join(" > "),
      outcome: fail ? "failed" : /<skipped\b/.test(body) ? "skipped" : "passed",
      message: unescape(said).trim().slice(0, 1500),
    };
  });
}

export function readRun({ xml, code, signal, error }: { xml: string | null; code: number | null; signal: string | null; error?: string | undefined }): Run {
  const no = (why: string): Unmeasured => ({ kind: "unmeasured", why });
  if (error) return no(`it didn't start: ${error}`);
  if (signal || code === null) return no(`it was stopped by ${signal ?? "something unknown"}`);
  if (xml === null) return no(`exit ${code} and no report`);
  const declared = /<testsuites\b[^>]*\btests="(\d+)"/.exec(xml)?.[1];
  const cases = casesIn(xml);
  if (!declared || !xml.trimEnd().endsWith("</testsuites>")) return no("its report is cut off");
  if (Number(declared) !== cases.length) return no(`its report names ${cases.length} of ${declared} tests`);
  if (!cases.length) return no("no test ran");
  const failed = cases.some((c) => c.outcome === "failed");
  if (failed !== (code !== 0)) return no(failed ? "exit 0 with a failed test" : `exit ${code} with no failed test`);
  return { kind: "measured", cases };
}

export function verdictOf(args: readonly string[], r: { stdout: string; stderr: string; code: number | null; signal: string | null; error?: string | undefined }): AppCall {
  const text = `${r.stdout}\n${r.stderr}`;
  const line = text.split("\n").find((l) => l.trim() && !/ is now `/.test(l)) ?? "";
  const as = (verdict: AppCall["verdict"], said = line): AppCall => ({ args, verdict, said: said.trim().slice(0, 200) });
  if (r.error || r.signal || r.code === null) return as("failed", r.error ?? `stopped by ${r.signal ?? "something unknown"}`);
  if (/isn't in the Rust daemon yet/.test(text)) return as("not yet");
  if (/^error: (unexpected argument|unrecognized subcommand)/m.test(text)) return as("refused");
  if (args.includes("--json") && !text.split("\n").some(isJsonObject)) return as("failed", `exit ${r.code} without a JSON answer: ${line}`);
  if (!args.includes("--json") && r.code !== 0) return as("failed", `exit ${r.code}: ${line}`);
  return as("answered");
}

function isJsonObject(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    JSON.parse(line);
    return true;
  } catch {
    // Not JSON, which is the answer itself.
    return false;
  }
}

export function wholeNumber(option: string, value: string): number {
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error(`rust-parity: --${option} takes a whole number from 1, not "${value}"`);
  return Number(value);
}

export async function measure(run: (again: boolean) => Promise<Run>): Promise<Run> {
  const first = await run(false);
  if (first.kind === "measured") return first;
  const second = await run(true);
  return second.kind === "measured" ? second : { kind: "unmeasured", why: `${first.why}; the second time: ${second.why}` };
}

const casesOf = (run: Run | null): readonly Case[] => (run?.kind === "measured" ? run.cases : []);

function repeatedNames(runs: readonly (Run | null)[]): Set<string> {
  return new Set(runs.flatMap((r) => casesOf(r).flatMap((c, i, all) => (all.findIndex((o) => o.name === c.name) < i ? [c.name] : []))));
}

function byTest(run: Run | null, repeated: ReadonlySet<string>): Map<string, Case> {
  const count = new Map<string, number>();
  return new Map(
    casesOf(run).map((c) => {
      const nth = (count.get(c.name) ?? 0) + 1;
      count.set(c.name, nth);
      return [repeated.has(c.name) ? `${c.name} (no. ${nth} of this name)` : c.name, c];
    }),
  );
}

type Tests = ReadonlyMap<string, Case>;

const seenIn = (tests: Tests, test: string): Seen => tests.get(test)?.outcome ?? "missing";

function differs(ts: Tests, rust: Tests, test: string): boolean {
  const was = ts.get(test)?.outcome;
  const is = rust.get(test)?.outcome;
  return is === "failed" ? was !== "failed" : !is && was === "passed";
}

const entryFor = (known: readonly Known[], file: string, test: string): Known | undefined => known.find((k) => k.file === file && k.test === test);

const expected = (known: readonly Known[], file: string, rust: Tests, test: string): Known | undefined => (rust.get(test)?.outcome === "failed" ? entryFor(known, file, test) : undefined);

export function wantsRepeat({ file, ts, rust }: Pick<FileRun, "file" | "ts" | "rust">, known: readonly Known[]): boolean {
  if (ts.kind !== "measured" || rust.kind !== "measured") return false;
  const repeated = repeatedNames([ts, rust]);
  const [onTs, onRust] = [byTest(ts, repeated), byTest(rust, repeated)];
  return [...new Set([...onTs.keys(), ...onRust.keys()])].some((test) => differs(onTs, onRust, test) && !expected(known, file, onRust, test));
}

export function judge({ files, whole, runs, known, calls }: Input): Verdict {
  const v: Verdict = {
    compared: 0,
    tsPassed: 0,
    rustPassed: 0,
    unknown: [],
    onlyOnce: [],
    known: [],
    passesAgain: [],
    gone: whole ? known.filter((k) => !files.includes(k.file)) : [],
    leftOut: [],
    failsOnTs: [],
    unmeasured: files.filter((f) => !runs.some((r) => r.file === f)).map((file) => ({ file, why: "it never ran" })),
    refused: calls.filter((c) => c.verdict !== "answered"),
  };
  for (const { file, ts, rust, rustAgain } of runs) {
    const without = [
      { on: "TypeScript", run: ts },
      { on: "Rust", run: rust },
      { on: "Rust, repeated for a failure", run: rustAgain },
    ].flatMap(({ on, run }) => (run?.kind === "unmeasured" ? [{ file, why: `${on}: ${run.why}` }] : []));
    v.unmeasured.push(...without);
    if (without.length) continue;
    const repeated = repeatedNames([ts, rust, rustAgain]);
    const [onTs, onRust, onSecond] = [byTest(ts, repeated), byTest(rust, repeated), byTest(rustAgain ?? rust, repeated)];
    for (const [test, { outcome, message }] of onTs) {
      if (outcome === "failed") v.failsOnTs.push({ file, test, message });
      if (outcome !== "passed") continue;
      if ([onRust, onSecond].some((r) => ["passed", "failed"].includes(seenIn(r, test)))) v.compared++;
      if (onRust.get(test)?.outcome === "skipped") {
        v.leftOut.push({ file, test });
        continue;
      }
      v.tsPassed++;
      if (onRust.get(test)?.outcome === "passed") v.rustPassed++;
    }
    for (const test of new Set([...onTs.keys(), ...onRust.keys(), ...onSecond.keys()])) {
      const [first, second] = [differs(onTs, onRust, test), differs(onTs, onSecond, test)];
      const bad = first ? onRust : onSecond;
      if (!first && !second) continue;
      const message = bad.get(test)?.message ?? MISSING;
      const entry = expected(known, file, onRust, test) ?? expected(known, file, onSecond, test);
      const missing = (first && !onRust.has(test)) || (second && !onSecond.has(test));
      const saidFirst = seenIn(onRust, test);
      const saidSecond = seenIn(onSecond, test);
      if (entry && !missing) v.known.push({ ...entry, message, first: saidFirst, second: rustAgain ? saidSecond : "not run" });
      else if (first && second) v.unknown.push({ file, test, message });
      else v.onlyOnce.push({ file, test, message, first: saidFirst, second: saidSecond });
    }
    for (const entry of known.filter((k) => k.file === file && !v.known.some((d) => d.file === k.file && d.test === k.test))) {
      const outcome = onRust.get(entry.test)?.outcome;
      if (outcome === "skipped" || (!outcome && onTs.get(entry.test)?.outcome !== "passed")) v.gone.push(entry);
      else if (outcome === "passed") v.passesAgain.push(entry);
    }
  }
  return v;
}

export const comparedNothing = (v: Verdict): boolean => v.compared === 0;

export const isRed = (v: Verdict): boolean => comparedNothing(v) || v.unknown.length > 0 || v.unmeasured.length > 0 || v.refused.length > 0;
