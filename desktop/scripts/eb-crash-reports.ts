import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { RUNS_FILE, type LaunchLine } from "./eb-drive.ts";

export type Launch = { output: string; app: string; check: string; pid: number | null; started: number; ended: { at: number; code: number | null; signal: string | null } | null };

export type Frame = { image: string; symbol: string | null; offset: number | null };

export type CrashReport = { file: string; procName: string; procPath: string; pid: number | null; parentPid: number | null; launched: number; exception: string; frames: Frame[] };

export const REPORT_DIRS = [join(homedir(), "Library", "Logs", "DiagnosticReports"), "/Library/Logs/DiagnosticReports"];

const SLACK_MS = 250;
const TAIL_LINES = 60;
const FRAMES = 20;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (ms: number): string => new Date(ms).toISOString();

export function launchLine(raw: string): LaunchLine | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    // A line cut short when a check was killed mid-write: the launch it describes is listed without it.
    return null;
  }
  if (!isRecord(v)) return null;
  const output = text(v["output"]);
  const at = count(v["at"]);
  if (output === null || at === null) return null;
  if (v["kind"] === "start") {
    const app = text(v["app"]);
    const check = text(v["check"]);
    return app !== null && check !== null ? { kind: "start", output, app, check, pid: count(v["pid"]), at } : null;
  }
  if (v["kind"] === "end") return { kind: "end", output, at, code: count(v["code"]), signal: text(v["signal"]) };
  return null;
}

export function launchesOf(lines: readonly LaunchLine[]): Launch[] {
  const byOutput = new Map<string, Launch>();
  for (const line of lines) {
    switch (line.kind) {
      case "start":
        byOutput.set(line.output, { output: line.output, app: line.app, check: line.check, pid: line.pid, started: line.at, ended: null });
        break;
      case "end": {
        const launch = byOutput.get(line.output);
        if (launch) launch.ended = { at: line.at, code: line.code, signal: line.signal };
        break;
      }
      default: {
        const never: never = line;
        throw new Error(`unknown launch line ${JSON.stringify(never)}`);
      }
    }
  }
  return [...byOutput.values()].sort((a, b) => a.started - b.started);
}

export function reportTime(stamp: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))? ([+-])(\d{2})(\d{2})$/.exec(stamp);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac, sign, oh, om] = m;
  const ms = Number((frac ?? "").padEnd(3, "0").slice(0, 3));
  const offset = (Number(oh) * 60 + Number(om)) * 60_000 * (sign === "-" ? -1 : 1);
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms) - offset;
}

export function crashReport(file: string, raw: string): CrashReport | null {
  const cut = raw.indexOf("\n");
  if (cut < 0) return null;
  let body: unknown;
  try {
    body = JSON.parse(raw.slice(cut + 1));
  } catch {
    // Not a two-part .ips (an older format, or one still being written): it is listed by name only.
    return null;
  }
  if (!isRecord(body)) return null;
  const procPath = text(body["procPath"]);
  const stamp = text(body["procLaunch"]);
  const launched = stamp === null ? null : reportTime(stamp);
  if (procPath === null || launched === null) return null;
  const exception = isRecord(body["exception"]) ? body["exception"] : {};
  const images = Array.isArray(body["usedImages"]) ? body["usedImages"] : [];
  const threads = Array.isArray(body["threads"]) ? body["threads"] : [];
  const faulting = threads[count(body["faultingThread"]) ?? 0];
  const frames = isRecord(faulting) && Array.isArray(faulting["frames"]) ? faulting["frames"] : [];
  const imageName = (index: number | null): string => {
    const image = index === null ? undefined : images[index];
    if (!isRecord(image)) return "???";
    return text(image["name"]) ?? basename(text(image["path"]) ?? "???");
  };
  return {
    file,
    procName: text(body["procName"]) ?? basename(procPath),
    procPath,
    pid: count(body["pid"]),
    parentPid: count(body["parentPid"]),
    launched,
    exception: [text(exception["type"]), text(exception["signal"])].filter((p) => p !== null).join(" ") || "unknown exception",
    frames: frames.filter(isRecord).map((f) => ({ image: imageName(count(f["imageIndex"])), symbol: text(f["symbol"]), offset: count(f["symbolLocation"]) ?? count(f["imageOffset"]) })),
  };
}

export function inApp(procPath: string, app: string): boolean {
  const hidden = procPath.indexOf("/*/");
  if (hidden < 0) return procPath.startsWith(`${app}/`);
  const shown = app.replace(/^\/Users\/[^/]+\//, "/Users/USER/");
  return shown.startsWith(procPath.slice(0, hidden + 1)) && procPath.slice(hidden + 3).startsWith(`${basename(app)}/`);
}

export function launchOf(report: CrashReport, launches: readonly Launch[], now: number): Launch | null {
  const fits = launches.filter((l, i) => {
    const until = l.ended?.at ?? launches.slice(i + 1).find((n) => n.app === l.app)?.started ?? now;
    return inApp(report.procPath, l.app) && report.launched >= l.started - SLACK_MS && report.launched <= until + SLACK_MS;
  });
  return fits.reduce<Launch | null>((last, l) => (l.started <= report.launched + SLACK_MS && (last === null || l.started > last.started) ? l : last), null);
}

function reportFiles(): string[] {
  const found: string[] = [];
  for (const dir of REPORT_DIRS.flatMap((d) => [d, join(d, "Retired")])) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (name.endsWith(".ips")) found.push(join(dir, name));
  }
  return found;
}

function show(runs: string): void {
  const recorded = join(runs, RUNS_FILE);
  const lines = existsSync(recorded) ? readFileSync(recorded, "utf8").split("\n").filter(Boolean) : [];
  const launches = launchesOf(lines.map(launchLine).filter((l) => l !== null));
  const now = Date.now();
  const reports = reportFiles().flatMap((file) => {
    try {
      return [{ file, report: crashReport(file, readFileSync(file, "utf8")) }];
    } catch (e) {
      // Gone between the listing and the read (ReportCrash retires old reports): say so, and the rest still print.
      console.log(`${basename(file)} couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  });
  const ours = new Map<Launch, CrashReport[]>();
  const others: string[] = [];
  for (const { file, report } of reports) {
    const launch = report && launchOf(report, launches, now);
    if (report && launch) ours.set(launch, [...(ours.get(launch) ?? []), report]);
    else
      others.push(
        report
          ? `${basename(file)}: ${report.procPath}, pid ${report.pid} (parent ${report.parentPid}), launched ${iso(report.launched)}, ${report.exception}`
          : `${basename(file)}: not a report this script reads`,
      );
  }

  console.log(`${launches.length} launches of the app recorded, ${reports.length} crash reports on this runner`);
  for (const [i, l] of launches.entries()) {
    const ended = l.ended ? `ended ${iso(l.ended.at)} (${l.ended.signal ? `signal ${l.ended.signal}` : `code ${l.ended.code}`})` : "no exit recorded";
    const crashed = ours.get(l);
    console.log(
      `::group::${l.check}, launch ${i + 1}: ${l.app}, pid ${l.pid}, started ${iso(l.started)}, ${ended}${crashed ? `, ${crashed.length} crash report${crashed.length > 1 ? "s" : ""}` : ""}`,
    );
    const out = existsSync(l.output) ? readFileSync(l.output, "utf8").trimEnd().split("\n") : [];
    console.log(out.length && out.some(Boolean) ? out.slice(-TAIL_LINES).join("\n") : "(no output)");
    console.log("::endgroup::");
  }

  if (ours.size) mkdirSync(join(runs, "crash-reports"), { recursive: true });
  for (const [l, crashed] of ours) {
    for (const r of crashed) {
      try {
        copyFileSync(r.file, join(runs, "crash-reports", basename(r.file)));
      } catch (e) {
        // Gone after it was read: its frames still print below, only the upload misses it.
        console.log(`${basename(r.file)} couldn't be copied for the upload: ${e instanceof Error ? e.message : String(e)}`);
      }
      console.log(`CRASH ${basename(r.file)}: ${r.procName} pid ${r.pid} (parent ${r.parentPid}), launched ${iso(r.launched)}, ${r.exception}`);
      console.log(`  from ${l.check}'s launch at ${iso(l.started)} (launcher pid ${l.pid}): ${r.procPath}`);
      for (const [n, f] of r.frames.slice(0, FRAMES).entries()) console.log(`  ${String(n).padStart(2)}  ${f.image}  ${f.symbol ?? "???"}${f.offset === null ? "" : ` + ${f.offset}`}`);
    }
  }
  if (!ours.size) console.log("no crash report matches a launch of the app");
  if (others.length) console.log(`crash reports not from a launch of the app, left out of the upload:\n  ${others.join("\n  ")}`);
}

if (import.meta.main) {
  const runs = process.argv[2];
  if (!runs) {
    console.error("usage: bun desktop/scripts/eb-crash-reports.ts <the folder KIWI_EB_RUNS names>");
    process.exit(2);
  }
  show(runs);
}
