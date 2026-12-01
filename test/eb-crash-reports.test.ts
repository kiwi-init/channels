import { describe, expect, test } from "bun:test";

import { crashReport, launchesOf, launchLine, launchOf, reportTime, type Launch } from "../desktop/scripts/eb-crash-reports.ts";

const APP = "/Users/runner/work/channels/channels/desktop/release-eb/build/dev-macos-arm64/Channels-dev.app";
const at = (iso: string): number => Date.parse(iso);

function ips(procPath: string, procLaunch: string): string {
  const header = { app_name: "main", timestamp: "2026-11-30 22:11:12.00 +0000", bug_type: "309", name: "main" };
  const body = {
    procName: "main",
    procPath,
    pid: 5093,
    parentPid: 5090,
    procLaunch,
    exception: { type: "EXC_BREAKPOINT", signal: "SIGTRAP" },
    faultingThread: 1,
    usedImages: [{ name: "main", path: `${APP}/Contents/MacOS/main` }, { path: "/usr/lib/system/libsystem_kernel.dylib" }],
    threads: [{ frames: [{ imageIndex: 1, imageOffset: 10 }] }, { frames: [{ imageIndex: 0, symbol: "JSC::crash", symbolLocation: 12 }, { imageIndex: 1, imageOffset: 4242 }, { imageIndex: 9 }] }],
  };
  return `${JSON.stringify(header)}\n${JSON.stringify(body, null, 2)}`;
}

const launches = (): Launch[] =>
  launchesOf([
    { kind: "start", output: "/r/1.log", app: APP, check: "eb-ui-check", pid: 5040, at: at("2026-11-30T22:11:01.000Z") },
    { kind: "end", output: "/r/1.log", at: at("2026-11-30T22:11:06.000Z"), code: 0, signal: null },
    { kind: "start", output: "/r/2.log", app: APP, check: "eb-ui-check", pid: 5090, at: at("2026-11-30T22:11:06.500Z") },
    { kind: "start", output: "/r/3.log", app: "/private/var/folders/x/kiwi-env-check-1/app/Channels.app", check: "eb-env-check", pid: 2556, at: at("2026-11-30T22:11:07.000Z") },
  ]);

describe("matching a macOS crash report to a launch of the app (spec #21133)", () => {
  test("a report's launch time is read with its offset and fraction", () => {
    expect(reportTime("2026-11-30 22:11:06.9560 +0000")).toBe(at("2026-11-30T22:11:06.956Z"));
    expect(reportTime("2026-11-30 14:11:06.95 -0800")).toBe(at("2026-11-30T22:11:06.950Z"));
    expect(reportTime("2026-11-30 22:11:06 +0000")).toBe(at("2026-11-30T22:11:06.000Z"));
    expect(reportTime("yesterday")).toBeNull();
  });

  test("the crashing thread's frames are named by their image", () => {
    const r = crashReport("main-2026-11-30-221112.ips", ips(`${APP}/Contents/MacOS/main`, "2026-11-30 22:11:06.9560 +0000"));
    expect(r?.exception).toBe("EXC_BREAKPOINT SIGTRAP");
    expect(r?.frames).toEqual([
      { image: "main", symbol: "JSC::crash", offset: 12 },
      { image: "libsystem_kernel.dylib", symbol: null, offset: 4242 },
      { image: "???", symbol: null, offset: null },
    ]);
  });

  test("a report from inside the app, launched while one of our launches ran, is that launch's", () => {
    const r = crashReport("a.ips", ips(`${APP}/Contents/MacOS/main`, "2026-11-30 22:11:06.9560 +0000"));
    if (!r) throw new Error("the report didn't parse");
    expect(launchOf(r, launches(), at("2026-11-30T22:12:10Z"))?.output).toBe("/r/2.log");
  });

  test("a report from the same app launched before any of our launches is not ours", () => {
    const r = crashReport("old.ips", ips(`${APP}/Contents/MacOS/main`, "2026-11-30 21:40:00.0000 +0000"));
    if (!r) throw new Error("the report didn't parse");
    expect(launchOf(r, launches(), at("2026-11-30T22:12:10Z"))).toBeNull();
  });

  test("a report from another program on the runner, launched in our window, is not ours", () => {
    const r = crashReport("other.ips", ips("/Applications/Xcode.app/Contents/MacOS/Xcode", "2026-11-30 22:11:06.9560 +0000"));
    if (!r) throw new Error("the report didn't parse");
    expect(launchOf(r, launches(), at("2026-11-30T22:12:10Z"))).toBeNull();
  });

  test("an app path that only starts with ours is not ours", () => {
    const r = crashReport("near.ips", ips(`${APP}-copy/Contents/MacOS/main`, "2026-11-30 22:11:06.9560 +0000"));
    if (!r) throw new Error("the report didn't parse");
    expect(launchOf(r, launches(), at("2026-11-30T22:12:10Z"))).toBeNull();
  });

  test("a launch that ended has no later crash of the app", () => {
    const one = launchesOf([
      { kind: "start", output: "/r/1.log", app: APP, check: "smoke-eb", pid: 1, at: at("2026-11-30T22:00:00Z") },
      { kind: "end", output: "/r/1.log", at: at("2026-11-30T22:00:10Z"), code: 0, signal: null },
    ]);
    const r = crashReport("late.ips", ips(`${APP}/Contents/MacOS/main`, "2026-11-30 22:05:00.0000 +0000"));
    if (!r) throw new Error("the report didn't parse");
    expect(launchOf(r, one, at("2026-11-30T22:12:10Z"))).toBeNull();
  });

  test("macOS hides the home and temp folders in a report's path; the location kind and the app's name still have to match (drill run 46660238887)", () => {
    const TMP_APP = "/private/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/kiwi-env-check-2BP33t/app/Channels.app";
    const drill = launchesOf([
      { kind: "start", output: "/r/1.log", app: TMP_APP, check: "eb-env-check", pid: 2929, at: at("2026-12-01T13:50:37.932Z") },
      { kind: "end", output: "/r/1.log", at: at("2026-12-01T13:50:40.516Z"), code: 133, signal: null },
      { kind: "start", output: "/r/4.log", app: APP, check: "eb-frame-check", pid: 4421, at: at("2026-12-01T13:40:25.696Z") },
      { kind: "end", output: "/r/4.log", at: at("2026-12-01T13:40:27.708Z"), code: 0, signal: null },
      { kind: "start", output: "/r/5.log", app: APP, check: "eb-frame-check", pid: 4465, at: at("2026-12-01T13:40:27.713Z") },
      { kind: "end", output: "/r/5.log", at: at("2026-12-01T13:40:28.218Z"), code: 133, signal: null },
    ]);
    const now = at("2026-12-01T14:00:00Z");
    const of = (path: string, launched: string): string | null => {
      const r = crashReport("drill.ips", ips(path, launched));
      if (!r) throw new Error("the report didn't parse");
      return launchOf(r, drill, now)?.output ?? null;
    };
    expect(of("/private/var/folders/*/Channels.app/Contents/MacOS/main", "2026-12-01 13:50:38.006 +0000")).toBe("/r/1.log");
    expect(of("/Users/USER/*/Channels-dev.app/Contents/MacOS/main", "2026-12-01 13:40:27.776 +0000")).toBe("/r/5.log");
    expect(of("/Users/USER/*/Channels-dev.app/Contents/MacOS/main", "2026-12-01 13:40:26.100 +0000")).toBe("/r/4.log");
    expect(of("/Users/USER/*/Channels.app/Contents/MacOS/main", "2026-12-01 13:50:38.006 +0000")).toBeNull();
    expect(of("/private/var/folders/*/Channels-dev.app/Contents/MacOS/main", "2026-12-01 13:40:27.776 +0000")).toBeNull();
    expect(of("/Users/USER/*/Other.app/Contents/MacOS/main", "2026-12-01 13:40:27.776 +0000")).toBeNull();
    expect(of("/Users/USER/*/Channels-dev.app/Contents/MacOS/main", "2026-12-01 13:40:30.000 +0000")).toBeNull();
  });

  test("a recorded line that isn't one is skipped, and an exit joins its launch", () => {
    expect(launchLine("{ cut sho")).toBeNull();
    expect(launchLine(JSON.stringify({ kind: "start", output: "/r/1.log", at: 1 }))).toBeNull();
    const l = launchLine(JSON.stringify({ kind: "end", output: "/r/2.log", at: 5, code: null, signal: "SIGTRAP" }));
    expect(l).toEqual({ kind: "end", output: "/r/2.log", at: 5, code: null, signal: "SIGTRAP" });
    const joined = launchesOf([{ kind: "start", output: "/r/2.log", app: APP, check: "c", pid: 3, at: 1 }, ...(l ? [l] : [])]);
    expect(joined[0]?.ended).toEqual({ at: 5, code: null, signal: "SIGTRAP" });
  });
});
