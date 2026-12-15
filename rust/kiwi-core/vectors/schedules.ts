// Writes schedules.json: what the TypeScript schedule math answers for a
// spread of zones, dates and times around clock changes. The Rust tests in
// kiwi-core/tests/vectors.rs read it and must answer the same.
// Run from the repo root: bun rust/kiwi-core/vectors/schedules.ts
import { dueOn, nextOccurrence, withinWindow, readCheckpointView } from "../../../packages/core/src/checkpoint-schedule.ts";
import { lastRun, nextRun, readWhen, whenText, readSchedule, scheduleNameOf, dueSchedules } from "../../../packages/core/src/schedules.ts";

const ZONES = [
  "UTC",
  "America/Sao_Paulo",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Kolkata",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Asia/Kathmandu",
  "America/St_Johns",
  "Pacific/Apia",
  "europe/paris",
];
const START = Date.parse("2026-01-01T00:00:00Z");
const HOUR = 3_600_000;
// Every 7h17m across two years hits every hour of day and both DST edges in each zone.
const instants: number[] = [];
for (let t = START; t < START + 2 * 365 * 24 * HOUR; t += 7 * HOUR + 17 * 60_000) instants.push(t);
// Plus the exact minutes around the 2026 transitions in the US and EU.
for (const iso of [
  "2026-03-08T06:59:00Z",
  "2026-03-08T07:00:00Z",
  "2026-03-29T00:59:00Z",
  "2026-03-29T01:00:00Z",
  "2026-10-25T00:59:00Z",
  "2026-10-25T01:00:00Z",
  "2026-11-01T05:59:00Z",
  "2026-11-01T06:00:00Z",
])
  instants.push(Date.parse(iso));

const ATS = ["00:00", "00:30", "01:30", "02:00", "02:30", "03:00", "09:00", "12:45", "23:50"];
const due: unknown[] = [];
const dates: string[] = [];
for (let d = 0; d < 730; d += 23) dates.push(new Date(START + d * 24 * HOUR).toISOString().slice(0, 10));
for (const d of ["2026-03-08", "2026-03-29", "2026-10-25", "2026-11-01", "2026-04-05", "2026-09-27", "2026-02-15", "2026-10-04"]) dates.push(d);
for (const tz of ZONES) for (const date of dates) for (const at of ATS) due.push([date, at, tz, dueOn(date, at, tz)]);

const runs: unknown[] = [];
const WHENS = ["hourly :00", "hourly :30", "hourly :45", "daily 09:00", "weekdays 02:30", "weekends 23:50", "sun 01:30", "mon,wed,fri 00:00"];
for (const tz of ZONES)
  for (const w of WHENS) {
    const when = readWhen(`${w} tz=${tz}`)!;
    for (let i = 0; i < instants.length; i += 151) {
      const now = instants[i]!;
      runs.push([when, now, lastRun(when, now), nextRun(when, now)]);
    }
  }

const occurrences: unknown[] = [];
for (const tz of ZONES)
  for (const at of ["00:00", "02:30", "09:00"])
    for (let i = 0; i < instants.length; i += 127) {
      const daily = { at, tz };
      const next = nextOccurrence(daily, instants[i]!);
      occurrences.push([daily, instants[i], next, withinWindow(daily, next.id, next.due), withinWindow(daily, next.id, next.due + 300_000)]);
    }

const whenTexts = [
  "weekdays 09:00 tz=America/Sao_Paulo",
  "09:30",
  "Friday,monday 14:00",
  "hourly :15",
  "weekdays 25:00",
  "someday 09:00",
  "daily 09:00 tz=Mars/Base",
  "weekends 10:00",
  "sat,sun 10:00",
  "SUN,Sat 10:00 TZ=Europe/London",
  "hourly :60",
  "hourly 15",
  "daily",
  "daily 09:00 extra",
  "  mon   07:05  tz=Asia/Kolkata ",
  "tue,xyz 09:00",
  "mon, 09:00",
  "tz=UTC 09:00",
  "hourly :05 tz=america/new_york",
].map((t) => {
  const w = readWhen(t);
  return [t, w, w ? whenText(w) : null];
});

const scheduleValues = [
  ["triage", "weekdays 09:00 tz=America/Sao_Paulo off | Triage new GitHub issues"],
  ["triage", "weekdays 09:00"],
  ["Bad Name", "daily 09:00 | x"],
  ["a", "daily 09:00 |   "],
  ["a", "daily 09:00 off|x"],
  ["a", "daily 09:00 toff | x"],
  ["a", "off | x"],
  ["a", "daily 09:00 | a | b"],
  ["a-b-c", "hourly :15 tz=UTC | ping"],
  ["-a", "daily 09:00 | x"],
  ["t", `daily 09:00 | ${"x".repeat(4000)}`],
  ["t", `daily 09:00 | ${"x".repeat(4001)}`],
  ["t", `daily 09:00 | ${"😀".repeat(2000)}`],
  ["t", `daily 09:00 | ${"😀".repeat(2001)}`],
].map(([n, v]) => [n, v, readSchedule(n!, v!)?.prompt.length ?? null, readSchedule(n!, v!) && { ...readSchedule(n!, v!), prompt: readSchedule(n!, v!)!.prompt.slice(0, 40) }]);

const names = ["  Triage GitHub!  ", "--x--", "Ünïcode name", "a".repeat(50), "a b".repeat(20), "", "___", "Hello  World 2"].map((n) => [n, scheduleNameOf(n)]);

const SP = "America/Sao_Paulo";
const set = Date.parse("2026-12-01T00:00:00Z");
const factSets = [
  [
    ["schedule.triage", { value: `weekdays 09:00 tz=${SP} | Triage`, ts: set }],
    ["schedule.paused", { value: `daily 09:00 tz=${SP} off | never`, ts: set }],
  ],
  [
    ["schedule.triage", { value: `weekdays 09:00 tz=${SP} | Triage`, ts: set }],
    ["schedule-ran.triage", { value: "2026-12-14T09:00", ts: set }],
  ],
  [
    ["schedule.b", { value: "hourly :00 | b", ts: set }],
    ["schedule.a", { value: "hourly :00 | a", ts: set }],
    ["schedule.c", { value: "daily 11:00 | c", ts: set }],
    ["note.x", { value: "hourly :00 | no" }],
  ],
];
const dues: unknown[] = [];
for (const fs of factSets)
  for (const iso of ["2026-12-14T12:05:00Z", "2026-12-14T19:00:00Z", "2026-12-14T11:30:00Z", "2026-12-13T12:05:00Z"]) {
    const now = Date.parse(iso);
    dues.push([fs, now, dueSchedules(new Map(fs as never), now).map((d) => [d.schedule.name, d.run])]);
  }

const views = [
  {
    daily: { at: "09:00", tz: SP },
    next: { id: "2026-12-14T09:00", due: 1 },
    log: [
      { id: "2026-12-13T09:00", due: 5, state: "answered", seq: 4 },
      { id: "x", due: 1, state: "open" },
      { id: "2026-12-12T09:00", due: 5, state: "missed", why: "relay asleep" },
      { id: "2026-12-12T09:00", due: 5, state: "missed", why: "bored" },
      { id: "2026-12-12T09:00", due: 1.5, state: "open" },
    ],
  },
  { daily: { at: "09:00", tz: SP, extra: 1 }, next: { id: "bad", due: 1 }, log: "nope" },
  { daily: { at: "9:00", tz: SP }, next: null },
  null,
  "x",
].map((v) => [v, readCheckpointView(v)]);

await Bun.write(new URL("./schedules.json", import.meta.url), JSON.stringify({ due, runs, occurrences, whenTexts, scheduleValues, names, dues, views }));
console.log(`due ${due.length}, runs ${runs.length}, occurrences ${occurrences.length}`);
