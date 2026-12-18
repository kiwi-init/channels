import { dueOn } from "./checkpoint-schedule.ts";

export const SCHEDULE_FACT = "schedule.";
export const RAN_FACT = "schedule-ran.";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const AT = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MIN = /^:([0-5]\d)$/;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const SCHEDULE_PROMPT_MAX = 4_000;

export type Day = (typeof DAYS)[number];

export type When = { kind: "daily"; days: Day[]; at: string; tz: string } | { kind: "hourly"; minute: number; tz: string };

export interface Schedule {
  name: string;
  when: When;
  prompt: string;
  off?: true;
}

export const isScheduleName = (v: string): boolean => NAME.test(v);

export const scheduleNameOf = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

function zoneKnown(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    // An unknown zone throws a RangeError: that's the answer, not a failure.
    return false;
  }
}

const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"];

function readDays(word: string): Day[] | null {
  if (word === "daily") return [...DAYS];
  if (word === "weekdays") return WEEKDAYS;
  if (word === "weekends") return ["sat", "sun"];
  const days = word.split(",").map((d) => d.slice(0, 3));
  if (!days.every((d): d is Day => (DAYS as readonly string[]).includes(d))) return null;
  return DAYS.filter((d) => days.includes(d));
}

export function readWhen(text: string, fallbackTz = "UTC"): When | null {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const tzWord = words.find((w) => w.startsWith("tz="));
  const tz = tzWord
    ? text
        .trim()
        .split(/\s+/)
        .find((w) => w.toLowerCase() === tzWord)!
        .slice(3)
    : fallbackTz;
  if (!zoneKnown(tz)) return null;
  const rest = words.filter((w) => !w.startsWith("tz="));
  if (rest[0] === "hourly" && rest.length === 2) {
    const m = MIN.exec(rest[1]!);
    return m ? { kind: "hourly", minute: Number(m[1]), tz } : null;
  }
  const [dayWord, at, ...more] = rest.length === 1 && AT.test(rest[0]!) ? ["daily", rest[0]] : rest;
  if (!dayWord || !at || more.length || !AT.test(at)) return null;
  const days = readDays(dayWord);
  return days?.length ? { kind: "daily", days, at, tz } : null;
}

export function whenText(w: When): string {
  if (w.kind === "hourly") return `hourly :${String(w.minute).padStart(2, "0")} tz=${w.tz}`;
  const days = w.days.length === 7 ? "daily" : w.days.join(",") === WEEKDAYS.join(",") ? "weekdays" : w.days.join(",") === "sun,sat" ? "weekends" : w.days.join(",");
  return `${days} ${w.at} tz=${w.tz}`;
}

export function readSchedule(name: string, value: string): Schedule | null {
  if (!isScheduleName(name)) return null;
  const cut = value.indexOf("|");
  if (cut < 0) return null;
  const head = value.slice(0, cut).trim();
  const prompt = value.slice(cut + 1).trim();
  const off = /(^|\s)off$/.test(head);
  const when = readWhen(off ? head.replace(/\s*off$/, "") : head);
  if (!when || !prompt || prompt.length > SCHEDULE_PROMPT_MAX) return null;
  return { name, when, prompt, ...(off ? { off: true as const } : {}) };
}

export const scheduleText = (s: Pick<Schedule, "when" | "prompt" | "off">): string => `${whenText(s.when)}${s.off ? " off" : ""} | ${s.prompt.trim()}`;

export function editedSchedule(was: Pick<Schedule, "off"> | undefined, when: When, prompt: string): Pick<Schedule, "when" | "prompt" | "off"> | { why: string } {
  const what = prompt.trim();
  if (!what) return { why: "say what the orchestrator should do each time" };
  if (what.length > SCHEDULE_PROMPT_MAX)
    return { why: `the task is ${what.length} characters, over the ${SCHEDULE_PROMPT_MAX} a scheduled task holds: put the details in project memory and point to them` };
  return { when, prompt: what, ...(was?.off ? { off: true as const } : {}) };
}

export function schedulesOf(facts: ReadonlyMap<string, { value: string }>): Schedule[] {
  const out: Schedule[] = [];
  for (const [key, f] of facts) {
    if (!key.startsWith(SCHEDULE_FACT)) continue;
    const s = readSchedule(key.slice(SCHEDULE_FACT.length), f.value);
    if (s) out.push(s);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

const formats = new Map<string, { date: Intl.DateTimeFormat; hour: Intl.DateTimeFormat }>();

function formatsIn(tz: string): { date: Intl.DateTimeFormat; hour: Intl.DateTimeFormat } {
  const known = formats.get(tz);
  if (known) return known;
  const made = {
    date: new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }),
    hour: new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit" }),
  };
  formats.set(tz, made);
  return made;
}

const dateIn = (tz: string, t: number): string => formatsIn(tz).date.format(new Date(t));

const HOURS_AROUND = 3;

const dayOf = (date: string): Day => DAYS[new Date(`${date}T12:00:00Z`).getUTCDay()]!;

export interface Run {
  id: string;
  due: number;
}

function runsAround(w: When, now: number, back: number, ahead: number): Run[] {
  const out: Run[] = [];
  if (w.kind === "hourly") {
    const base = Math.floor(now / HOUR_MS) * HOUR_MS;
    for (let h = -Math.min(back * 24, HOURS_AROUND); h <= Math.min(ahead * 24, HOURS_AROUND); h++) {
      const t = base + h * HOUR_MS;
      const date = dateIn(w.tz, t);
      const hour = formatsIn(w.tz).hour.format(new Date(t));
      const at = `${hour.padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
      const due = dueOn(date, at, w.tz);
      if (due !== null && !out.some((r) => r.due === due)) out.push({ id: `${date}T${at}`, due });
    }
  } else {
    const today = Date.parse(`${dateIn(w.tz, now)}T12:00:00Z`);
    for (let d = -back; d <= ahead; d++) {
      const date = new Date(today + d * DAY_MS).toISOString().slice(0, 10);
      if (!w.days.includes(dayOf(date))) continue;
      const due = dueOn(date, w.at, w.tz);
      if (due !== null && !out.some((r) => r.id === `${date}T${w.at}`)) out.push({ id: `${date}T${w.at}`, due });
    }
  }
  return out.sort((a, b) => a.due - b.due);
}

export const scheduleFacts = (name: string, facts: ReadonlyMap<string, unknown>): string[] => [`${SCHEDULE_FACT}${name}`, `${RAN_FACT}${name}`].filter((k) => facts.has(k));

export const lastRun = (w: When, now: number): Run | null =>
  runsAround(w, now, 8, 0)
    .filter((r) => r.due <= now)
    .at(-1) ?? null;

export const nextRun = (w: When, now: number): Run | null => runsAround(w, now, 0, 8).find((r) => r.due > now) ?? null;

const LATE_MS = 6 * HOUR_MS;

export function dueSchedules(facts: ReadonlyMap<string, { value: string; ts?: number }>, now: number): { schedule: Schedule; run: Run }[] {
  const out: { schedule: Schedule; run: Run }[] = [];
  for (const s of schedulesOf(facts)) {
    if (s.off) continue;
    const run = lastRun(s.when, now);
    if (!run || now - run.due > LATE_MS) continue;
    const since = facts.get(`${SCHEDULE_FACT}${s.name}`)?.ts ?? 0;
    if (run.due < since) continue;
    if (facts.get(`${RAN_FACT}${s.name}`)?.value === run.id) continue;
    out.push({ schedule: s, run });
  }
  return out.sort((a, b) => a.run.due - b.run.due);
}

export const scheduledText = (s: Schedule, run: Run, mc = "kiwi"): string =>
  `Scheduled task "${s.name}" (${whenText(s.when)}, this run ${run.id}) is due. A person set it up to run on its own, so do it now as if they had just asked in the main chat, then post the result there: ${s.prompt}\n\n(\`${mc} schedule\` lists every scheduled task.)`;
