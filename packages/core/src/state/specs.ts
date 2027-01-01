import { isEnded } from "../finished.ts";
import { omit } from "../omit.ts";
import type { Frozen } from "./types.ts";
import type { Message, SpecVerdict } from "../protocol.ts";
import { cutText } from "../whole-text.ts";
import { askOfMessage, type Lookup } from "./asks.ts";
import { isPerson, sameAuthor } from "./people.ts";
import { openRound } from "./tasks.ts";
import type { AskHead, ChannelState, Member, Spec, Task } from "./types.ts";

const MAX_BACKS = 20;
const MAX_EDITORS = 40;
const MAX_COMMENTS = 100;
const OLD_TITLE_MAX = 200;

export type SpecStage = "draft" | "queued" | "working" | "delivered" | "accepted" | "dropped";

type SpecEvent =
  | { op: "spec.set"; ask: number; text: string; v?: number }
  | { op: "spec.approve"; ask: number; v: number }
  | { op: "spec.ready"; ask: number; v: number }
  | { op: "spec.unready"; ask: number; v: number }
  | { op: "spec.result"; ask: number; verdict: SpecVerdict; note?: string; v?: number }
  | { op: "spec.delete"; ask: number; why?: string };

export const specLease = (ask: number): string => `spec/${ask}`;

export function specGate(specs: Frozen<ReadonlyMap<number, Spec>>, ask: number | undefined): string | null {
  if (ask === undefined) return "a task is a step of a spec: file it under the person's message whose approved spec it serves (--ask N)";
  const spec = specs.get(ask);
  if (!spec) return `#${ask} has no spec yet: write one (kiwi spec write ${ask} --file spec.md), and a person approves it before any task is filed`;
  if (spec.result) return `#${ask}'s spec is ${spec.result.verdict === "accepted" ? "accepted" : "dropped"}: no new work goes under it`;
  if (!spec.approved) return `#${ask}'s spec isn't approved yet: a person approves it, then its tasks are filed`;
  if (changedSinceApproval(spec)) return `#${ask}'s spec changed since it was approved: a person approves the change before new work goes under it`;
  return null;
}

export function taskSpecRefusal(
  state: Pick<ChannelState, "specs" | "specsOnly" | "askHeads" | "threadOf" | "placeOf" | "tasks">,
  anchors: { re?: number; from?: number },
  look: Lookup = state,
): string | null {
  if (state.specsOnly === null) return null;
  const ask = anchors.re !== undefined ? askOfMessage(look, anchors.re) : anchors.from !== undefined ? state.tasks.get(anchors.from)?.ask : undefined;
  return specGate(state.specs, ask);
}

export function judgesSpec(members: Frozen<ReadonlyMap<string, Member>>, head: Pick<AskHead, "by">, name: string): boolean {
  const m = members.get(name);
  if (!m || !isPerson(m)) return false;
  return m.owner || sameAuthor(members.get(head.by), m) || !!m.answersDecisions;
}

const JUDGES = "only the person who asked, the owner or a person who answers decisions approves a spec or judges what it delivered";

export function foldSpec(specs: Map<number, Spec>, askHeads: ReadonlyMap<number, AskHead>, m: Pick<Message, "seq" | "from">, ev: SpecEvent, at: number, judge: boolean, lead: boolean): string | null {
  const head = askHeads.get(ev.ask);
  if (!head || !(ev.ask < m.seq)) return `#${ev.ask} isn't a person's message that a spec is written for`;
  const spec = specs.get(ev.ask);
  if (ev.op === "spec.delete") {
    if (!spec) return `#${ev.ask} has no spec to delete`;
    if (!lead && !judge) return "only the lead, or a person who approves the spec, deletes it";
    specs.delete(ev.ask);
    return null;
  }
  if (spec?.result) return `#${ev.ask}'s spec is ${spec.result.verdict === "accepted" ? "accepted" : "dropped"}, so it no longer changes`;
  const mark = { seq: m.seq, by: m.from, at };
  if (ev.op === "spec.set") {
    if (ev.v !== undefined && ev.v !== spec?.v) return `#${ev.ask}'s spec changed since that version: read it again, then change it`;
    if (!spec) {
      specs.set(ev.ask, { ask: ev.ask, text: ev.text, v: m.seq, by: m.from, at, started: mark, edits: 1, editors: [m.from], backs: [], wordsAt: m.seq });
      return null;
    }
    const editors = spec.editors.includes(m.from) ? spec.editors : [...spec.editors, m.from].slice(-MAX_EDITORS);
    const keeps = spec.approved && !changedSinceApproval(spec) && (lead || judge) ? { approved: { ...spec.approved, v: m.seq, text: ev.text } } : {};
    const changes = spec.approved && unticked(ev.text) !== unticked(spec.text) ? { changes: [...(spec.changes ?? []), m.seq].slice(-MAX_BACKS) } : {};
    specs.set(ev.ask, { ...spec, text: ev.text, v: m.seq, by: m.from, at, edits: spec.edits + 1, editors, ...keeps, ...changes, ...(movedOn(spec.text, ev.text) ? { wordsAt: m.seq } : {}) });
    return null;
  }
  if (!spec) return `#${ev.ask} has no spec yet`;
  if (ev.op === "spec.ready") {
    if (!lead && !judge && !spec.editors.includes(m.from)) return "only who wrote the spec, the lead or a person who approves it marks it ready";
    if (ev.v !== spec.v) return `#${ev.ask}'s spec changed since that version: read it again, then mark it ready`;
    specs.set(ev.ask, { ...spec, ready: { ...mark, v: ev.v } });
    return null;
  }
  if (ev.op === "spec.unready") {
    if (!lead && !judge && !spec.editors.includes(m.from)) return "only who wrote the spec, the lead or a person who approves it takes back its ready mark";
    if (ev.v !== spec.v) return `#${ev.ask}'s spec changed since that version: read it again, then take back its ready mark`;
    if (spec.ready?.v !== spec.v) return `#${ev.ask}'s spec isn't marked ready at this version, so there's no mark to take back`;
    const unmarked = { ...spec };
    delete unmarked.ready;
    specs.set(ev.ask, unmarked);
    return null;
  }
  if (ev.op === "spec.approve") {
    if (!judge) return JUDGES;
    if (ev.v !== spec.v) return `#${ev.ask}'s spec changed since that version: read it again, then approve`;
    specs.set(ev.ask, { ...spec, approved: { ...mark, v: ev.v, text: spec.text } });
    return null;
  }
  if (!judge) {
    if (!lead || ev.verdict === "back") return JUDGES;
    if (ev.verdict === "accepted" && !spec.approved) return `#${ev.ask}'s spec isn't approved: a person approves it before the lead closes it`;
    if (ev.verdict === "accepted" && !allTicked(spec.text)) return `#${ev.ask}'s spec has boxes left to tick under Done when: the lead closes it once every one is ticked`;
  }
  if (ev.v !== undefined && spec.wordsAt !== undefined && ev.v < spec.wordsAt) return `#${ev.ask}'s spec changed since that version: read it again, then decide`;
  if (ev.verdict === "back") {
    if (!spec.approved) return `#${ev.ask}'s spec isn't approved, so nothing was delivered to send back`;
    specs.set(ev.ask, { ...spec, backs: [...spec.backs, { ...mark, note: ev.note ?? "" }].slice(-MAX_BACKS) });
    return null;
  }
  specs.set(ev.ask, { ...spec, result: { ...mark, verdict: ev.verdict, ...(ev.note ? { note: ev.note } : {}) } });
  return null;
}

export function commentedSpec(specs: Frozen<ReadonlyMap<number, Pick<Spec, "ask" | "result" | "comments">>>, seq: number): number | undefined {
  if (specs.get(seq) && !specs.get(seq)!.result) return seq;
  for (const spec of specs.values()) if (!spec.result && spec.comments?.some((c) => c.seq === seq)) return spec.ask;
  return undefined;
}

export function noteSpecComment(specs: Map<number, Spec>, parent: number | undefined, root: number, m: Pick<Message, "seq" | "from">): void {
  if (parent === undefined) return;
  const ask = commentedSpec(specs, parent) ?? (root < m.seq ? commentedSpec(specs, root) : undefined);
  const spec = ask === undefined ? undefined : specs.get(ask);
  if (!spec) return;
  specs.set(spec.ask, { ...spec, comments: [...(spec.comments ?? []), { seq: m.seq, by: m.from }].slice(-MAX_COMMENTS) });
}

export function specOfComment(state: Pick<ChannelState, "specs">, seq: number): Frozen<Spec | undefined> {
  for (const spec of state.specs.values()) if (!spec.result && spec.comments?.some((c) => c.seq === seq)) return spec;
  return undefined;
}

export function onSpec(state: Pick<ChannelState, "specs" | "askHeads" | "tasks" | "lead" | "members">, ask: number): Set<string> {
  const spec = state.specs.get(ask);
  if (!spec) return new Set();
  const named = [state.askHeads.get(ask)?.by, ...spec.editors, ...(spec.comments ?? []).map((c) => c.by), ...specTasks(state, ask).map((t) => t.owner), state.lead];
  return new Set(named.filter((n): n is string => !!n && !!state.members.get(n)?.active));
}

export function hearsAboutSpec(state: Pick<ChannelState, "specs" | "askHeads" | "tasks" | "lead" | "members">, ask: number, me: string): boolean {
  return state.lead && state.members.get(state.lead)?.active ? state.lead === me : onSpec(state, ask).has(me);
}

export function unansweredComments(spec: Frozen<Pick<Spec, "comments" | "by" | "v">>, me: string): number[] {
  const comments = spec.comments ?? [];
  const answered = (c: { seq: number; by: string }, i: number) => comments.slice(i + 1).some((l) => l.by !== c.by) || (spec.v > c.seq && spec.by !== c.by);
  return comments.filter((c, i) => c.by !== me && !answered(c, i)).map((c) => c.seq);
}

const allTicked = (text: string): boolean => doneWhen(text).every((b) => b.done);

export function closesOnItsOwn(state: Pick<ChannelState, "tasks">, spec: Spec): boolean {
  return !spec.result && doneWhen(spec.text).length > 0 && specStage(state, spec) === "delivered";
}

export function cancelledWithSpec<T extends Frozen<Task>>(state: { tasks: ReadonlyMap<number, T> }, ask: number): T[] {
  return specTasks(state, ask).filter((t) => t.state !== "done" && !t.archived);
}

export function specTitleOf(text: string): string | null {
  const line = text.split("\n").find((l) => /^#\s+\S/.test(l));
  return line ? line.replace(/^#\s+/, "").trim() : null;
}

export function withTitleOnly(spec: Spec): Spec {
  const { ask, v, by, at, started, edits, editors, result, comments, room } = spec;
  const title = cutText(specTitleOf(spec.text) ?? "", OLD_TITLE_MAX);
  return {
    ask,
    text: title ? `# ${title}` : "",
    v,
    by,
    at,
    started,
    edits,
    editors,
    ...(result ? { result: omit(result, "note") } : {}),
    backs: [],
    ...(room !== undefined ? { ...(comments ? { comments } : {}), room } : {}),
    titleOnly: true,
  };
}

export function specTitle(spec: Pick<Spec, "text" | "ask">): string {
  return specTitleOf(spec.text) ?? `#${spec.ask}`;
}

const BOX_RE = /^(\s*[-*+]\s+)\[([ xX])\]\s+(.*)$/;

const linesOf = (text: string): string[] => text.split("\n").map((l) => l.replace(/\r$/, ""));

export const unticked = (text: string): string =>
  linesOf(text)
    .map((l) => l.replace(BOX_RE, (_, lead: string, _mark: string, rest: string) => `${lead}[ ] ${rest}`).trimEnd())
    .join("\n")
    .trim();

const doneAt = (text: string): boolean[] => linesOf(text.trimStart()).map((l) => (BOX_RE.exec(l)?.[2] ?? " ") !== " ");

function movedOn(before: string, after: string): boolean {
  if (unticked(before) !== unticked(after)) return true;
  const now = doneAt(after);
  return doneAt(before).some((done, line) => done && !now[line]);
}

export function changedAfterApproval(spec: Frozen<Pick<Spec, "changes">>, seq: number): boolean {
  return !!spec.changes?.includes(seq);
}

export function changedSinceApproval(spec: Pick<Spec, "text" | "approved">): boolean {
  return !!spec.approved && unticked(spec.text) !== unticked(spec.approved.text);
}

export interface DoneWhen {
  text: string;
  done: boolean;
}

const DONE_HEADING_RE = /^#{1,6}\s+done\b/i;

export function doneWhen(text: string): DoneWhen[] {
  let under = false;
  const all: (DoneWhen & { under: boolean })[] = [];
  for (const line of linesOf(text)) {
    if (/^#{1,6}\s/.test(line)) {
      under = DONE_HEADING_RE.test(line);
      continue;
    }
    const box = BOX_RE.exec(line);
    if (box) all.push({ text: box[3]!.trim(), done: box[2] !== " ", under });
  }
  const listed = all.some((b) => b.under) ? all.filter((b) => b.under) : all;
  return listed.map(({ text, done }) => ({ text, done }));
}

export function specTasks<T extends Frozen<Task>>(state: { tasks: ReadonlyMap<number, T> }, ask: number): T[] {
  return [...state.tasks.values()].filter((t) => t.ask === ask).sort((a, b) => a.id - b.id);
}

const working = (t: Frozen<Task>): boolean => t.state !== "done" && !t.archived && !t.cancelled;

export function specStage(state: Pick<ChannelState, "tasks">, spec: Frozen<Spec>): SpecStage {
  if (spec.result) return spec.result.verdict === "accepted" ? "accepted" : "dropped";
  if (!spec.approved) return "draft";
  const work = specTasks(state, spec.ask).filter((t) => !t.cancelled);
  if (work.some(working)) return "working";
  const back = spec.backs.at(-1)?.seq ?? 0;
  const closed = Math.max(0, ...work.map((t) => t.closedSeq ?? 0));
  return work.length > 0 && closed > back && doneWhen(spec.text).every((b) => b.done) ? "delivered" : "queued";
}

const queuedSince = (spec: Frozen<Spec>): number => Math.max(spec.approved?.seq ?? 0, spec.backs.at(-1)?.seq ?? 0);

export function specQueue(state: Pick<ChannelState, "specs" | "tasks">): Frozen<Spec[]> {
  return [...state.specs.values()].filter((s) => specStage(state, s) === "queued" && !changedSinceApproval(s)).sort((a, b) => queuedSince(a) - queuedSince(b));
}

function specOfTask(state: Pick<ChannelState, "specs" | "tasks">, task: number): Frozen<Spec | undefined> {
  const ask = state.tasks.get(task)?.ask;
  return ask === undefined ? undefined : state.specs.get(ask);
}

export function setAsideBySpec(state: Pick<ChannelState, "specs" | "tasks">, task: number): boolean {
  return specOfTask(state, task)?.result?.verdict === "dropped";
}

export type Reaches = (name: string) => boolean;

export function freeAgents(state: Pick<ChannelState, "members" | "tasks" | "lead" | "facts">, reaches: Reaches = () => true): string[] {
  const busy = new Set<string>();
  for (const t of state.tasks.values()) {
    if (t.state === "done" || t.archived) continue;
    if (t.owner) busy.add(t.owner);
    if (t.review && t.review !== "*" && openRound(t)) busy.add(t.review);
  }
  return [...state.members.values()]
    .filter((m) => m.active && !isPerson(m) && m.kind !== "computer" && m.name !== state.lead && !busy.has(m.name) && !isEnded(state, m.name) && reaches(m.name))
    .map((m) => m.name);
}

export function specPlanner(state: Pick<ChannelState, "leases">, ask: number): string | undefined {
  return state.leases.get(specLease(ask))?.holder;
}

export function tickDoneWhen(text: string, words: string, done = true): { text: string } | { why: string } {
  const want = words.trim().toLowerCase();
  if (!want) return { why: "say which box: a few words of its line" };
  const hits = linesOf(text).flatMap((line, i) => {
    const box = BOX_RE.exec(line);
    return box && box[3]!.toLowerCase().includes(want) ? [i] : [];
  });
  if (!hits.length) return { why: `no box in the spec says “${words.trim()}”` };
  if (hits.length > 1) return { why: `${hits.length} boxes say “${words.trim()}”: use more of the line` };
  const at = hits[0]!;
  const lines = text.split("\n");
  const end = lines[at]!.endsWith("\r") ? "\r" : "";
  lines[at] = `${linesOf(lines[at]!)[0]!.replace(BOX_RE, (_, lead: string, _mark: string, rest: string) => `${lead}[${done ? "x" : " "}] ${rest}`)}${end}`;
  return { text: lines.join("\n") };
}
