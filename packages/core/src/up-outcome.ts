export type UpResult = "restored" | "running" | "skipped" | "failed" | "printed" | "planned" | "waiting";

type UpSkip = "unsupported" | "tool" | "unverified" | "left" | "idle" | "unknown" | "launch";

type UpLaunch = "unrecorded" | "replayable" | "unchecked" | "needs-launcher" | "not-replayable";

export interface UpOutcome {
  channel: string;
  handle: string;
  folder: string;
  result: UpResult;
  why: string;
  skip?: UpSkip;
  before?: boolean;
  stopped?: string;
  report?: string;
  nickname?: string;
  launch?: UpLaunch;
  vars?: string[];
  place?: string;
}

const RESULTS: readonly UpResult[] = ["restored", "running", "skipped", "failed", "printed", "planned", "waiting"];
const REPORT_ID = /^[a-f0-9]{16,64}$/;
const reportId = (v: unknown): string | null => (typeof v === "string" && REPORT_ID.test(v) ? v : null);
const SKIPS: readonly UpSkip[] = ["unsupported", "tool", "unverified", "left", "idle", "unknown", "launch"];
const LAUNCHES: readonly UpLaunch[] = ["unrecorded", "replayable", "unchecked", "needs-launcher", "not-replayable"];
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VARS_MAX = 100;
const varNames = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= VARS_MAX && v.every((n) => typeof n === "string" && VAR_NAME.test(n)) ? v : null);
const TEXT_MAX = 2_000;
const SEATS_MAX = 200;

const text = (v: unknown): string | null => (typeof v === "string" && v.length <= TEXT_MAX ? v : null);

function readOutcome(x: unknown): UpOutcome | null {
  if (typeof x !== "object" || x === null) return null;
  const channel = "channel" in x ? text(x.channel) : null;
  const handle = "handle" in x ? text(x.handle) : null;
  const folder = "folder" in x ? text(x.folder) : null;
  const why = "why" in x ? text(x.why) : null;
  const result = "result" in x ? RESULTS.find((r) => r === x.result) : undefined;
  const skip = "skip" in x ? SKIPS.find((k) => k === x.skip) : undefined;
  const before = "before" in x && typeof x.before === "boolean" ? x.before : undefined;
  const stopped = "stopped" in x ? text(x.stopped) : null;
  const report = "report" in x ? reportId(x.report) : null;
  const nickname = "nickname" in x ? text(x.nickname) : null;
  const launch = "launch" in x ? LAUNCHES.find((k) => k === x.launch) : undefined;
  const vars = "vars" in x ? varNames(x.vars) : null;
  const place = "place" in x ? text(x.place) : null;
  return channel && handle && folder !== null && why !== null && result
    ? {
        channel,
        handle,
        folder,
        result,
        why,
        ...(skip ? { skip } : {}),
        ...(before !== undefined ? { before } : {}),
        ...(stopped ? { stopped } : {}),
        ...(report ? { report } : {}),
        ...(nickname ? { nickname } : {}),
        ...(launch ? { launch } : {}),
        ...(vars ? { vars } : {}),
        ...(place ? { place } : {}),
      }
    : null;
}

export function readUpOutcomes(stdout: string): UpOutcome[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // kiwi up --json writes one JSON value; anything else is no answer.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("seats" in parsed) || !Array.isArray(parsed.seats)) return null;
  return parsed.seats.slice(0, SEATS_MAX).flatMap((s: unknown) => {
    const o = readOutcome(s);
    return o ? [o] : [];
  });
}

export interface UpReport {
  report: string;
  result: "restored" | "running" | "failed" | "waiting";
  why: string;
  vars?: string[];
  place?: string;
}

const PLACE_SUFFIX = ", in ";

export const placedWhy = (why: string, place: string | undefined): string => (place ? `${why}${PLACE_SUFFIX}${place}` : why);

export const unplacedWhy = (why: string, place: string | undefined): string => (place && why.endsWith(`${PLACE_SUFFIX}${place}`) ? why.slice(0, -(PLACE_SUFFIX.length + place.length)) : why);

const REPORT_RESULTS: readonly UpReport["result"][] = ["restored", "running", "failed", "waiting"];

export function readUpReports(stdout: string): UpReport[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // kiwi up --reports --json writes one JSON value; anything else is no answer.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("reports" in parsed) || !Array.isArray(parsed.reports)) return null;
  return parsed.reports.slice(0, SEATS_MAX).flatMap((r: unknown): UpReport[] => {
    if (typeof r !== "object" || r === null) return [];
    const report = "report" in r ? reportId(r.report) : null;
    const why = "why" in r ? text(r.why) : null;
    const result = "result" in r ? REPORT_RESULTS.find((k) => k === r.result) : undefined;
    const vars = "vars" in r ? varNames(r.vars) : null;
    const place = "place" in r ? text(r.place) : null;
    return report && why !== null && result ? [{ report, result, why, ...(vars?.length ? { vars } : {}), ...(place ? { place } : {}) }] : [];
  });
}

const NOT_ANSWERING = "started, but it is not answering: ";
const BY_HAND = "; to start it by hand: ";

export const notAnsweringWhy = (line: string, byHand: string): string => `${NOT_ANSWERING}${line}${BY_HAND}${byHand}`;

export function readNotAnswering(why: string): { line: string; byHand: string } | null {
  if (!why.startsWith(NOT_ANSWERING)) return null;
  const rest = why.slice(NOT_ANSWERING.length);
  const at = rest.lastIndexOf(BY_HAND);
  return at < 0 ? null : { line: rest.slice(0, at), byHand: rest.slice(at + BY_HAND.length) };
}

export const reportIds = (x: unknown): string[] | null => {
  if (!Array.isArray(x) || !x.length || x.length > SEATS_MAX) return null;
  const ids = x.flatMap((v) => {
    const id = reportId(v);
    return id ? [id] : [];
  });
  return ids.length === x.length ? ids : null;
};

export interface UpChoices {
  seats: UpOutcome[];
  tmux: boolean;
}

export function readUpChoices(stdout: string): UpChoices | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // kiwi up --dry-run --json writes one JSON value; anything else is no plan.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || !("seats" in parsed) || !Array.isArray(parsed.seats) || !("tmux" in parsed) || typeof parsed.tmux !== "boolean") return null;
  if (parsed.seats.length > SEATS_MAX) return null;
  const seats: UpOutcome[] = [];
  for (const row of parsed.seats) {
    const o = readOutcome(row);
    if (!o) return null;
    seats.push(o);
  }
  return { seats, tmux: parsed.tmux };
}

export interface UpPick {
  channel: string;
  handle: string;
}

const part = (v: unknown): string | null => {
  const s = text(v);
  return s && s.trim() === s && !s.includes("/") ? s : null;
};

export function readUpPicks(x: unknown): [UpPick, ...UpPick[]] | null {
  if (!Array.isArray(x) || x.length > SEATS_MAX) return null;
  const picks: UpPick[] = [];
  for (const p of x) {
    const channel = typeof p === "object" && p !== null && "channel" in p ? part(p.channel) : null;
    const handle = typeof p === "object" && p !== null && "handle" in p ? part(p.handle) : null;
    if (!channel || !handle) return null;
    picks.push({ channel, handle });
  }
  const [first, ...rest] = picks;
  return first ? [first, ...rest] : null;
}

export const onlyArgs = (picks: readonly UpPick[]): string[] => picks.map((p) => `--only=${p.channel}/${p.handle}`);

export type LauncherKind = "executable" | "function" | "alias" | "builtin";

export type LauncherAnswer = { ok: true; launcher: string | null; kind: LauncherKind | null } | { ok: false; why: string };

const LAUNCHER_KINDS: readonly LauncherKind[] = ["executable", "function", "alias", "builtin"];
const LAUNCHER_MAX = 500;

export const launcherArgs = (seat: UpPick, words: string): string[] | null => {
  const channel = part(seat.channel);
  const handle = part(seat.handle);
  return channel && handle && words.length <= LAUNCHER_MAX && !/[\r\n\0]/.test(words) ? ["up", `--set-launcher=${words}`, `--seat=${handle}`, `--channel=${channel}`, "--json"] : null;
};

export function readLauncherSet(stdout: string, stderr: string): LauncherAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // A refused --set-launcher writes its reason to stderr and nothing to stdout.
    const said =
      stderr
        .trim()
        .split("\n")
        .at(-1)
        ?.replace(/^kiwi: /, "") ?? "";
    return { ok: false, why: text(said) || "kiwi up didn't answer" };
  }
  if (typeof parsed !== "object" || parsed === null) return { ok: false, why: "kiwi up didn't answer" };
  const launcher = "launcher" in parsed ? (parsed.launcher === null ? null : (text(parsed.launcher) ?? undefined)) : undefined;
  const kind = "kind" in parsed ? (parsed.kind === null ? null : (LAUNCHER_KINDS.find((k) => k === parsed.kind) ?? undefined)) : undefined;
  return launcher === undefined || kind === undefined ? { ok: false, why: "kiwi up didn't answer" } : { ok: true, launcher, kind };
}
