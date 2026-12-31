export type Outcome = "passed" | "failed" | "skipped";
export type Case = { name: string; outcome: Outcome; message: string };
export type Difference = { file: string; test: string; message: string };
export type Known = { file: string; test: string; wrong: "program" | "test"; why: string };
export type AppCall = { args: readonly string[]; verdict: "refused" | "not yet" | "answered"; said: string };
export type FileRun = { file: string; ts: Case[]; rust: Case[]; rustAgain: Case[] | null };

export type Verdict = {
  tsPassed: number;
  rustPassed: number;
  unknown: Difference[];
  onlyOnce: Difference[];
  known: (Known & { message: string })[];
  passesAgain: Known[];
  gone: Known[];
  leftOut: { file: string; test: string }[];
  failsOnTs: Difference[];
  unmeasured: string[];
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

const RANK: Record<Outcome, number> = { skipped: 0, passed: 1, failed: 2 };

function byName(cases: readonly Case[]): Map<string, Case> {
  const all = new Map<string, Case>();
  for (const c of cases) {
    const other = all.get(c.name);
    if (!other || RANK[c.outcome] > RANK[other.outcome]) all.set(c.name, c);
  }
  return all;
}

const same = (file: string, test: string) => (k: Known) => k.file === file && k.test === test;

function differences(file: string, ts: readonly Case[], rust: readonly Case[]): Difference[] {
  const onTs = byName(ts);
  const onRust = byName(rust);
  return [...new Set([...onTs.keys(), ...onRust.keys()])].flatMap((name) => {
    const [was, is] = [onTs.get(name)?.outcome, onRust.get(name)];
    const differs = is?.outcome === "failed" ? was !== "failed" : !is && was === "passed";
    return differs ? [{ file, test: name, message: is?.message ?? MISSING }] : [];
  });
}

export const wantsRepeat = (run: Pick<FileRun, "file" | "ts" | "rust">, known: readonly Known[]): boolean => differences(run.file, run.ts, run.rust).some((d) => !known.some(same(d.file, d.test)));

export function judge(runs: readonly FileRun[], known: readonly Known[], calls: readonly AppCall[]): Verdict {
  const v: Verdict = {
    tsPassed: 0,
    rustPassed: 0,
    unknown: [],
    onlyOnce: [],
    known: [],
    passesAgain: [],
    gone: [],
    leftOut: [],
    failsOnTs: [],
    unmeasured: [],
    refused: calls.filter((c) => c.verdict !== "answered"),
  };
  for (const { file, ts, rust, rustAgain } of runs) {
    const onTs = byName(ts);
    const onRust = byName(rust);
    if (onTs.size === 0) v.unmeasured.push(file);
    for (const { name, outcome, message } of onTs.values()) {
      if (outcome === "failed") v.failsOnTs.push({ file, test: name, message });
      if (outcome !== "passed") continue;
      if (onRust.get(name)?.outcome === "skipped") {
        v.leftOut.push({ file, test: name });
        continue;
      }
      v.tsPassed++;
      if (onRust.get(name)?.outcome === "passed") v.rustPassed++;
    }
    const first = differences(file, ts, rust);
    const second = differences(file, ts, rustAgain ?? rust);
    for (const d of first) {
      const entry = known.find(same(d.file, d.test));
      if (entry) v.known.push({ ...entry, message: d.message });
      else if (second.some((s) => s.test === d.test)) v.unknown.push(d);
      else v.onlyOnce.push(d);
    }
    if (onTs.size === 0) continue;
    for (const entry of known.filter((k) => k.file === file)) {
      const outcome = onRust.get(entry.test)?.outcome;
      if (outcome === "skipped" || (!outcome && onTs.get(entry.test)?.outcome !== "passed")) v.gone.push(entry);
      else if (outcome === "passed") v.passesAgain.push(entry);
    }
  }
  return v;
}

export const isRed = (v: Verdict): boolean => v.unknown.length > 0 || v.unmeasured.length > 0 || v.refused.length > 0;
