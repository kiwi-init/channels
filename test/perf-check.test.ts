import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairedCheck, perfCheck } from "../scripts/perf-check.ts";

const { reference, limits: budgets } = (await Bun.file("scripts/perf-budgets.json").json()) as {
  reference: Record<"@1x" | "@4x", number>;
  limits: Record<string, { what: string; at: string[]; per?: "@1x" | "@4x"; budget: number; gate: number | null; nightly?: boolean; source?: "feel" | "desktop-eb" }>;
};
const dir = mkdtempSync(join(tmpdir(), "kiwi-perf-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(boardMs: number, i: number, speed = 1, calibrated = true, at: Partial<Record<"@1x" | "@4x", number>> = {}, reload = { total: 500, inPage: 425 }, builds = 1.9): string {
  const file = join(dir, `run-${i}.json`);
  const calibration = (s: "@1x" | "@4x") => (calibrated ? { calibrationMs: at[s] ?? reference[s] * speed } : {});
  writeFileSync(
    file,
    JSON.stringify({
      "@1x": { reloadToFirstScreenMs: reload.total, ...calibration("@1x") },
      "reload, in page": { seededFrameMs: reload.inPage },
      "@4x": { switchMedianMs: { Board: boardMs, Spec: 40, Work: 90, Conversation: 95 }, ...calibration("@4x") },
      "typing while 10 agents post": { p95Ms: 30 },
      soak: { channelBuildsPerMessage: builds, heapSlopeMBPerHour: 60, nodesSlopePerHour: 152000, listenersSlopePerHour: 22000 },
    }),
  );
  return file;
}

const check = (files: string[], ...flags: string[]) => {
  const r = perfCheck(files, flags.includes("--nightly"));
  return { code: r.code, out: r.text };
};

test("every limit has a budget, and a gate is either unset or no tighter than its budget", () => {
  for (const [name, l] of Object.entries(budgets)) {
    expect({ name, budget: l.budget > 0 }).toEqual({ name, budget: true });
    if (l.gate !== null) expect({ name, ok: l.gate >= l.budget }).toEqual({ name, ok: true });
  }
});

test("the median of the runs is what's compared: one slow run doesn't fail, a slow median does", () => {
  const gate = budgets.boardMs!.gate;
  if (gate === null) return;
  expect(check([run(gate - 10, 1), run(gate * 3, 2), run(gate - 5, 3)]).code).toBe(0);
  const r = check([run(gate + 10, 4), run(gate + 20, 5), run(gate - 5, 6)]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("The Board @4x");
});

test("timings are scaled by each run's calibration: a slow runner's numbers aren't a regression", () => {
  const gate = budgets.boardMs!.gate;
  if (gate === null) return;
  const slow = check([run(gate * 1.5, 8, 2), run(gate * 1.6, 9, 2), run(gate * 1.4, 10, 2)]);
  expect(slow.code).toBe(0);
  expect(slow.out).toContain(`| The Board @4x | ${gate * 1.5} | ${gate * 0.75} |`);
  expect(check([run(gate * 1.5, 11), run(gate * 1.6, 12), run(gate * 1.4, 13)]).code).toBe(1);
});

test("a timing without its run's calibration counts as not measured", () => {
  const r = check([run(50, 14, 1, false)]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("The Board @4x: not measured");
});

test("a timing of 0 has no samples behind it, so it counts as not measured", () => {
  const empty = run(50, 33);
  writeFileSync(empty, readFileSync(empty, "utf8").replace('"p95Ms":30', '"p95Ms":0'));
  const r = check([empty]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("Typing while agents post, p95 key event: not measured");
});

test("a run whose calibration is out of range is left out of the scaled timings, and the output says why", () => {
  const gate = budgets.boardMs!.gate;
  if (gate === null) return;
  const skewed = run(gate * 3, 15, 1, true, { "@4x": reference["@1x"] * 5.11 });
  const r = check([run(gate - 10, 16), skewed, run(gate - 5, 17)]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Left out of the scaled timings (2 of 3 runs kept):");
  expect(r.out).toContain("run-15.json: its @4x/@1x calibration ratio 5.11 is outside 3-5");
  const absurd = check([run(5000, 18, 1, true, { "@1x": 1e6, "@4x": 4e6 }), run(5000, 19, 1, true, { "@1x": 1e6, "@4x": 4e6 }), run(5000, 20)]);
  expect(absurd.code).toBe(1);
  expect(absurd.out).toContain("run-18.json: its @1x calibration 1000000 ms is outside 40-250");
  expect(absurd.out).toContain("The Board @4x: not measured (1 of 3 runs can be scaled, 2 needed)");
});

test("runs without a calibration are named, and too few calibrated runs fail the scaled gates", () => {
  const r = check([run(50, 21), run(2000, 22, 1, false), run(2000, 23, 1, false)]);
  expect(r.code).toBe(1);
  expect(r.out).toContain("run-22.json: it has no calibration");
  expect(r.out).toContain("Reload to first screen: not measured (1 of 3 runs can be scaled, 2 needed)");
});

test("Reload scales only its in-page part: the rest of the reload doesn't follow page CPU", () => {
  const fast = (i: number) => run(50, i, 0.5, true, {}, { total: 500, inPage: 425 });
  const r = check([fast(24), fast(25), fast(26)]);
  expect(r.out).toContain("| Reload to first screen | 500 | 925 |");
  expect(check([run(50, 27, 1, true, {}, { total: 500, inPage: -1 }), run(50, 28, 1, true, {}, { total: 500, inPage: -1 })]).out).toContain("Reload to first screen: not measured");
});

test("a calibrated run left out of just one timing is named, even when enough runs remain", () => {
  const r = check([run(50, 30), run(50, 31, 1, true, {}, { total: 500, inPage: 600 }), run(50, 32)]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("Left out of one timing:");
  expect(r.out).toContain("Reload to first screen: run-31.json has no usable value");
  expect(r.out).not.toContain("run-30.json has no usable value");
});

test("every perf-scale timing with a gate is scaled by the calibration at its CPU speed; perf-feel's, the desktop app's and the soak's rows aren't scaled", () => {
  for (const [name, l] of Object.entries(budgets))
    if (l.source === "feel" || l.source === "desktop-eb" || l.at[0] === "soak") expect({ name, per: l.per }).toEqual({ name, per: undefined });
    else if (l.gate !== null) expect({ name, per: l.per }).toEqual({ name, per: l.at[0] === "@4x" ? "@4x" : "@1x" });
});

function feel(i: number, values: Record<string, number> = {}): string {
  const file = join(dir, `feel-${i}.json`);
  const report: Record<string, Record<string, number> | number> = { rttMs: 150 };
  for (const l of Object.values(budgets).filter((x) => x.source === "feel")) {
    const [section, key] = l.at as [string, string];
    const v = values[key] ?? (l.gate ?? l.budget * 2) * 0.5;
    report[section] = { ...(report[section] as Record<string, number> | undefined), [key]: v };
  }
  writeFileSync(file, JSON.stringify(report));
  return file;
}

test("perf-feel runs are told apart by their rttMs, graded by their own median, unscaled, next to perf-scale's", () => {
  const scaled = [run(50, 40), run(50, 41), run(50, 42)];
  const ok = check([...scaled, feel(1), feel(2), feel(3)]);
  expect(ok.code).toBe(0);
  expect(ok.out).toContain("perf-feel, median of 3");
  const screens = budgets.feelFalseScreens!;
  expect(ok.out).toContain(`| ${screens.what} | 0.25 | | ${screens.gate} | ${screens.budget} |`);
  const flash = check([...scaled, feel(4, { falseScreens: 2 }), feel(5, { falseScreens: 1 }), feel(6)]);
  expect(flash.code).toBe(1);
  expect(flash.out).toContain(`${screens.what}: 1, over its gate ${screens.gate} (feelFalseScreens)`);
  expect(check([...scaled, feel(7, { falseScreens: 3 }), feel(8), feel(9)]).code).toBe(0);
});

test("without perf-feel runs (the nightly), perf-feel's rows are left out, not failed", () => {
  const r = check([run(50, 43), run(50, 44)]);
  expect(r.code).toBe(0);
  expect(r.out).not.toContain(budgets.feelFalseScreens!.what);
});

test("the soak's limits count only in the nightly run, and the gap to 0.20 is listed", () => {
  const files = [run(50, 7)];
  expect(check(files).out).not.toContain("Soak: heap growth per hour");
  expect(check(files, "--nightly").out).toContain("Soak: heap growth per hour");
  expect(check(files).out).toContain("Not yet at the 0.20 budget");
});

test("an open channel built again too often per message fails the nightly run, and only that one", () => {
  const often = [run(50, 8, 1, true, {}, { total: 500, inPage: 425 }, 3.2)];
  expect(check(often).code).toBe(0);
  const nightly = check(often, "--nightly");
  expect(nightly.code).toBe(1);
  expect(nightly.out).toContain("times the open channel is built again per message: 3.2, over its gate 2.5");
  expect(check([run(50, 9)], "--nightly").code).toBe(0);
  const barely = check([run(50, 8, 1, true, {}, { total: 500, inPage: 425 }, 2.504)], "--nightly");
  expect(barely.code).toBe(1);
  expect(barely.out).toContain("times the open channel is built again per message: 2.504, over its gate 2.5");
  expect(check([run(50, 8, 1, true, {}, { total: 500, inPage: 425 }, 2.5)], "--nightly").code).toBe(0);
});

test("every workflow step that pipes perf-check runs under pipefail, so an over-gate median fails it", () => {
  const steps = [".github/workflows/perf.yml"].flatMap((path) => {
    const wf = Bun.YAML.parse(readFileSync(path, "utf8")) as { jobs: Record<string, { steps?: { run?: string; shell?: string }[] }> };
    return Object.values(wf.jobs).flatMap((job) => (job.steps ?? []).filter((step) => step.run?.includes("perf-check.ts")).map((step) => ({ path, ...step })));
  });
  expect(steps.length).toBeGreaterThanOrEqual(1);
  for (const { path, run, shell } of steps) if (run!.includes("|")) expect({ path, shell }).toEqual({ path, shell: "bash" });
});

function pairRun(side: string, i: number, ms: { board?: number; chat?: number } = {}, extra: Record<string, unknown> = {}): string {
  const file = join(dir, `perf-pair-${i}-${side}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      control: side,
      app: side === "base" ? "b".repeat(40) : "h".repeat(40),
      "@1x": { reloadToFirstScreenMs: 500, calibrationMs: reference["@1x"] },
      "reload, in page": { seededFrameMs: 425 },
      "@4x": { switchMedianMs: { Board: ms.board ?? 150, Spec: 40, Work: 90, Conversation: ms.chat ?? 95 }, calibrationMs: reference["@4x"] },
      "typing while 10 agents post": { p95Ms: 30 },
      ...extra,
    }),
  );
  return file;
}

const pair = (base: { board?: number; chat?: number }, head: { board?: number; chat?: number }, offset = 0) => [
  ...[1, 4, 5, 8].map((i) => pairRun("base", offset + i, base)),
  ...[2, 3, 6, 7].map((i) => pairRun("head", offset + i, head)),
];

test("paired: a head more than 15% and more than 10 ms slower than its base is a regression, even under the gate", () => {
  const r = pairedCheck(pair({ board: 110 }, { board: 135 }, 100));
  expect(r.code).toBe(1);
  expect(r.text).toContain("| The Board @4x | 110 | 135 | +25 ms (+23%) | 150 | regression |");
});

test("paired: slower by more than 15% but not by more than 10 ms, or by more than 10 ms but not 15%, is no regression", () => {
  expect(pairedCheck(pair({ board: 50 }, { board: 59 }, 200)).code).toBe(0);
  expect(pairedCheck(pair({ board: 120 }, { board: 137 }, 300)).code).toBe(0);
});

test("paired: a gate the base also misses doesn't fail a head that isn't a regression, and says so", () => {
  const r = pairedCheck(pair({ chat: 400 }, { chat: 410 }, 400));
  expect(r.code).toBe(0);
  expect(r.text).toContain("over its gate, exempt: the base is over it too");
  expect(r.text).toContain("Over a gate the base also misses (not a failure):");
});

test("paired: a head newly over a gate the base meets fails, and a regression on a red base still fails", () => {
  const newlyRed = pairedCheck(pair({ chat: 320 }, { chat: 335 }, 500));
  expect(newlyRed.code).toBe(1);
  expect(newlyRed.text).toContain("over its gate 330, which the base meets (320)");
  const worse = pairedCheck(pair({ chat: 400 }, { chat: 480 }, 600));
  expect(worse.code).toBe(1);
  expect(worse.text).toContain("| regression |");
});

test("paired: missing or failed runs can't earn the exemption", () => {
  const files = pair({ chat: 400 }, { chat: 410 }, 700);
  const twoHeads = files.filter((f) => !/-70[367]-head\.json$/.test(f));
  const short = pairedCheck(twoHeads);
  expect(short.code).toBe(1);
  expect(short.text).toContain("head: 1 reports, 4 expected");
  expect(short.text).toContain("| The orchestrator's chat @4x | 400 | not measured |");
  expect(short.text).not.toContain("exempt: the base is over it too");
  const failed = pairedCheck(files, ["run 3 head"]);
  expect(failed.code).toBe(1);
  expect(failed.text).toContain("run 3 head: the run failed");
});

test("paired: uncalibrated runs, mislabelled reports and one app on both sides fail closed", () => {
  const files = pair({}, {}, 800);
  const uncalibrated = [
    ...files.slice(0, 6),
    pairRun("head", 806, {}, { "@4x": { switchMedianMs: { Board: 150, Spec: 40, Work: 90, Conversation: 95 } } }),
    pairRun("head", 807, {}, { "@4x": { switchMedianMs: { Board: 150, Spec: 40, Work: 90, Conversation: 95 } } }),
  ];
  expect(pairedCheck(uncalibrated).code).toBe(1);
  const mislabelled = [...files.slice(0, 7), pairRun("head", 808, {}, { control: "base" })];
  expect(pairedCheck(mislabelled).text).toContain("its control is base, its name says head");
  const sameApp = [...files.slice(0, 4), ...[2, 3, 6, 7].map((i) => pairRun("head", 900 + i, {}, { app: "b".repeat(40) }))];
  expect(pairedCheck(sameApp).text).toContain("base and head ran the same app commit");
});

const without = (metric: "Conversation" | "Board", ms: { board?: number; chat?: number }) => {
  const views: Record<string, number> = { Board: ms.board ?? 150, Spec: 40, Work: 90, Conversation: ms.chat ?? 95 };
  delete views[metric];
  return { "@4x": { switchMedianMs: views, calibrationMs: reference["@4x"] } };
};

test("paired: one missing value on either side fails that metric and names the file, never exempting it", () => {
  const red = { chat: 400 };
  const headGap = [
    ...[1, 4, 5, 8].map((i) => pairRun("base", 1000 + i, red)),
    ...[2, 3, 6].map((i) => pairRun("head", 1000 + i, { chat: 410 })),
    pairRun("head", 1007, {}, without("Conversation", { chat: 410 })),
  ];
  const h = pairedCheck(headGap);
  expect(h.code).toBe(1);
  expect(h.text).toContain("The orchestrator's chat @4x: perf-pair-1007-head.json has no usable value (the metric is missing)");
  expect(h.text).toContain("| The orchestrator's chat @4x | 400 | not measured |");
  expect(h.text).not.toContain("The orchestrator's chat @4x: 410, over its gate 330; the base is over it too");
  const baseGap = [
    pairRun("base", 1101, {}, without("Conversation", red)),
    ...[4, 5, 8].map((i) => pairRun("base", 1100 + i, red)),
    ...[2, 3, 6, 7].map((i) => pairRun("head", 1100 + i, { chat: 410 })),
  ];
  const b = pairedCheck(baseGap);
  expect(b.code).toBe(1);
  expect(b.text).toContain("The orchestrator's chat @4x: perf-pair-1101-base.json has no usable value (the metric is missing)");
});

test("paired: one unusable calibration on either side fails every scaled metric of that run, never exempting it", () => {
  const red = { chat: 400 };
  const offBounds = { "@4x": { switchMedianMs: { Board: 150, Spec: 40, Work: 90, Conversation: 410 }, calibrationMs: 5000 } };
  const head = [...[1, 4, 5, 8].map((i) => pairRun("base", 1200 + i, red)), ...[2, 3, 6].map((i) => pairRun("head", 1200 + i, { chat: 410 })), pairRun("head", 1207, {}, offBounds)];
  const h = pairedCheck(head);
  expect(h.code).toBe(1);
  expect(h.text).toContain("The orchestrator's chat @4x: perf-pair-1207-head.json has no usable value (its @4x calibration 5000 ms is outside");
  expect(h.text).not.toContain("exempt: the base is over it too");
  const base = [
    pairRun("base", 1301, {}, { "@4x": { switchMedianMs: { Board: 150, Spec: 40, Work: 90, Conversation: 400 }, calibrationMs: 5000 } }),
    ...[4, 5, 8].map((i) => pairRun("base", 1300 + i, red)),
    ...[2, 3, 6, 7].map((i) => pairRun("head", 1300 + i, { chat: 410 })),
  ];
  expect(pairedCheck(base).text).toContain("perf-pair-1301-base.json has no usable value (its @4x calibration 5000 ms is outside");
});

test("paired: the thresholds are compared unrounded, and exactly 15% or exactly 10 ms is not a regression", () => {
  expect(pairedCheck(pair({ board: 50 }, { board: 60 }, 1400)).code).toBe(0);
  const justOverMs = pairedCheck(pair({ board: 50 }, { board: 60.04 }, 1500));
  expect(justOverMs.code).toBe(1);
  expect(justOverMs.text).toContain("| The Board @4x | 50 | 60 | +10 ms (+20%) | 150 | regression |");
  expect(pairedCheck(pair({ board: 100 }, { board: 115 }, 1600)).code).toBe(0);
  expect(pairedCheck(pair({ board: 100 }, { board: 115.01 }, 1700)).code).toBe(1);
  expect(pairedCheck(pair({ board: 120 }, { board: 138 }, 1800)).code).toBe(0);
});
