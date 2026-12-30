import type { Frozen } from "./state/types.ts";
import { ago, markedText, taskStateWord } from "./format.ts";
import { inlineText } from "./membership.ts";
import { CHECKPOINT_MAX_LENGTH, type Message } from "./protocol.ts";
import { startWords } from "./request.ts";
import { commentsLine, commentsWaiting, quotedTitle } from "./spec-lines.ts";
import { unlessOutside } from "./state/rooms.ts";
import { snapshotLines } from "./task-snapshot.ts";
import { leadCheckpointKey, openRound, taskId, unnamedAsks, unnamedTasks, type ChannelState, type Fact, type Task } from "./state.ts";

export const REENTRY_MAX = 4_000;
const CHECKPOINT_SHOWN = 1_500;
const NOTE_SHOWN = 300;
const FOOTER_IDS = 8;
const WORDS_SHARE = 4;
const COMMENTS_NAMED = 2;
const pointer = (mc: string) => `Your open work: ${mc} task`;
const HEADER = "Where your work stands, from the channel (this session starts without what an earlier one knew):";

type Part = "owner" | "reviewer";

interface Block {
  text: string;
  task?: number;
  comments?: number;
  elsewhere?: string;
}

interface Item {
  id: string;
  line: string;
  kind: "task" | "question";
}

function partIn(t: Frozen<Task>, me: string): Part | null {
  if (t.state === "done" || t.archived) return null;
  if (t.owner === me) return "owner";
  if (t.review === me && openRound(t)) return "reviewer";
  return null;
}

export function leadCheckpointRefusal(state: ChannelState, me: string, text: string): string | null {
  if (!text.trim()) return "a lead checkpoint needs text: where the channel stands";
  if (text.length > CHECKPOINT_MAX_LENGTH) return `a lead checkpoint holds at most ${CHECKPOINT_MAX_LENGTH} characters; this one has ${text.length}`;
  if (state.lead !== me) return `only the lead writes a lead checkpoint, and the lead is ${state.lead ?? "nobody"}`;
  const left = [...unnamedTasks(text, state.tasks.values()).map(taskId), ...unnamedAsks(text, state.openAsks).map((seq) => `#${seq}`)];
  return left.length ? `a lead checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out ${left.join(", ")}` : null;
}

function leadCheckpoint(state: ChannelState, me: string): Frozen<Fact> | undefined {
  if (state.duty !== null) {
    const cp = state.checkpoint;
    return state.lead === me && cp ? { key: leadCheckpointKey(cp.by), value: cp.text, by: cp.by, ts: cp.at, seq: cp.seq } : undefined;
  }
  const f = state.facts.get(leadCheckpointKey(me));
  return state.lead === me && f?.by === me && f.expires === undefined ? f : undefined;
}

const leadNote = (f: Fact, mc: string) => `${mc} note "${f.key}"`;

function cutText(text: string, whole: string): string {
  return text.length > CHECKPOINT_SHOWN ? `${text.slice(0, CHECKPOINT_SHOWN)} …\n(cut here: ${whole} has all of it)` : text;
}

function checkpointText(text: string, task: number, mc: string): string {
  return cutText(text, `${mc} task show ${taskId(task)}`);
}

function leadBlock(f: Fact, now: number, mc: string): Block {
  return {
    text: [`Your lead checkpoint, ${ago(f.ts, now)} (#${f.seq}):`, `  │ ${markedText(cutText(f.value, leadNote(f, mc)))}`].join("\n"),
    elsewhere: `your lead checkpoint (${leadNote(f, mc)})`,
  };
}

function roundText(t: Task): string | null {
  const open = openRound(t);
  if (!open) return null;
  return `round ${open.n}${open.at ? ` at ${inlineText(open.at, 80)}` : ""}`;
}

function taskBlock(t: Task, part: Part, now: number, mc: string): Block {
  const round = roundText(t);
  const head =
    part === "owner"
      ? `${taskId(t.id)} “${inlineText(t.title, 160)}”: ${taskStateWord(t)}, yours${round && t.review ? `; ${round} is with ${inlineText(t.review, 40)}` : ""}`
      : `${taskId(t.id)} “${inlineText(t.title, 160)}”: ${round} is yours to review${t.owner ? ` (owner ${inlineText(t.owner, 40)})` : ""}`;
  const checkpoint = t.notes.findLast((n) => n.checkpoint);
  const last = t.notes.at(-1);
  const lines = checkpoint
    ? [head, `  checkpoint by ${inlineText(checkpoint.by, 40)}, ${ago(checkpoint.ts, now)} (#${checkpoint.seq}):`, `  │ ${markedText(checkpointText(checkpoint.text, t.id, mc))}`]
    : last
      ? [head, `  last note by ${inlineText(last.by, 40)}, ${ago(last.ts, now)}: ${inlineText(last.text, NOTE_SHOWN)}`]
      : [head];
  const snap =
    part === "owner" && t.snapshot
      ? [`  on disk at the end of a turn, ${ago(t.snapshot.ts, now)} (#${t.snapshot.seq}), ${inlineText(t.snapshot.path, 200)}:`, ...snapshotLines(t.snapshot).map((l) => `  │ ${l}`)]
      : [];
  return { text: [...lines, ...snap].join("\n"), task: t.id };
}

const many = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function countsText(tasks: number, questions: number, mc: string): string {
  return [...(tasks ? [`${many(tasks, "task")} (${mc} task)`] : []), ...(questions ? [`${many(questions, "question")} (${mc} status)`] : [])].join(", ");
}

const countItems = (items: readonly Item[], kind: Item["kind"]) => items.filter((x) => x.kind === kind).length;

function boardItems(state: ChannelState, me: string): Item[] {
  const tasks = [...state.tasks.values()].filter((t) => t.state !== "done" && !t.archived && partIn(t, me) === null).sort((a, b) => a.id - b.id);
  const asks = [...state.openAsks].sort((a, b) => a.seq - b.seq);
  return [
    ...tasks.map((t): Item => ({
      id: taskId(t.id),
      line: `${taskId(t.id)} ${taskStateWord(t)}${t.owner ? ` @${inlineText(t.owner, 40)}` : " unassigned"}: ${inlineText(t.title, 120)}`,
      kind: "task",
    })),
    ...asks.map((a): Item => ({
      id: `#${a.seq}`,
      line: `#${a.seq} question ${unlessOutside(state, [a], me, `from ${inlineText(a.from, 40)} to ${a.to?.length ? inlineText(a.to.join(", "), 80) : "everyone"}: ${inlineText(a.body, 120)}`)}`,
      kind: "question",
    })),
  ];
}

function boardText(items: readonly Item[], room: number, mc: string): string | null {
  const head = "The board you keep as lead:";
  let lines = 0;
  let used = head.length;
  while (lines < items.length && used + 1 + items[lines]!.line.length <= room) used += 1 + items[lines++]!.line.length;
  const textOf = (full: number, named: number): string => {
    const rest = items.slice(full);
    const byId = [...rest.filter((x) => x.kind === "question"), ...rest.filter((x) => x.kind === "task")];
    const left = byId.slice(named);
    const ids = byId.slice(0, named).map((x) => x.id);
    const counted = countsText(countItems(left, "task"), countItems(left, "question"), mc);
    const also = !rest.length
      ? []
      : [`also open: ${[...(ids.length ? [ids.join(", ")] : []), ...(left.length ? [counted] : [])].join(" and ")}${left.length ? "" : ` (${mc} task show T<n>, ${mc} show <n>)`}`];
    return [head, ...items.slice(0, full).map((x) => x.line), ...also].join("\n");
  };
  for (let full = lines; full >= 0; full--) {
    const text = textOf(full, items.length - full);
    if (text.length <= room) return text;
  }
  for (let named = items.length - 1; named >= 0; named--) {
    const text = textOf(0, named);
    if (text.length <= room) return text;
  }
  return null;
}

function commentBlocks(state: ChannelState, me: string, mc: string): Block[] {
  return commentsWaiting(state, me).map(({ spec, seqs }) => ({
    comments: spec.ask,
    text: `#${spec.ask}'s spec${quotedTitle(spec)}: ${commentsLine(spec.ask, seqs, mc)}`,
    elsewhere: `comments on #${spec.ask}'s spec (${mc} show ${spec.ask})`,
  }));
}

function footer(left: readonly Block[], mc: string): string {
  const ids = left.flatMap((b) => (b.task === undefined ? [] : [taskId(b.task)]));
  const named = ids.slice(0, FOOTER_IDS);
  const tasks = !named.length
    ? []
    : ids.length > named.length
      ? [`${named.join(", ")} and ${ids.length - named.length} more of your tasks (${mc} task lists them all; ${mc} task show T<n> shows one)`]
      : [`${named.join(", ")} (${mc} task show ${named[0]})`];
  const comments = left.filter((b) => b.comments !== undefined).length;
  const others = left.flatMap((b) => (b.elsewhere && (b.comments === undefined || comments <= COMMENTS_NAMED) ? [b.elsewhere] : []));
  const counted = comments > COMMENTS_NAMED ? [`comments on ${comments} specs (${mc} status)`] : [];
  return `Not shown here, to keep this short: ${[...tasks, ...others, ...counted].join("; ")}`;
}

function assemble(header: string | null, shown: readonly Block[], left: readonly Block[], mc: string): string {
  return [...(header && shown.length ? [header] : []), ...shown.map((b) => b.text), ...(left.length ? [footer(left, mc)] : [])].join("\n");
}

export function reentryText(state: ChannelState, me: string, now = Date.now(), max = REENTRY_MAX, mc = "kiwi", messages?: readonly Message[]): string | null {
  const work = openWork(state, me, now, max, mc);
  if (work === null || !messages) return work;
  const words = startWords(state, me, messages, now, Math.min(Math.floor(max / WORDS_SHARE), max - work.length - 1), mc);
  return words === null ? work : `${work}\n${words}`;
}

function openWork(state: ChannelState, me: string, now: number, max: number, mc: string): string | null {
  const mine = [...state.tasks.values()]
    .map((t) => ({ t, part: partIn(t, me) }))
    .filter((x): x is { t: Task; part: Part } => x.part !== null)
    .sort((a, b) => (a.part === b.part ? a.t.id - b.t.id : a.part === "owner" ? -1 : 1));
  const items = state.lead === me ? boardItems(state, me) : [];
  const lead = leadCheckpoint(state, me);
  const comments = commentBlocks(state, me, mc);
  const alone = !lead && !mine.length && !comments.length && !state.compact;
  const board = items.length ? boardText(items, alone ? max : Math.floor(max / 2), mc) : null;
  const boardCounts = countsText(countItems(items, "task"), countItems(items, "question"), mc);
  const blocks: Block[] = [
    ...(items.length ? [{ text: board ?? "", elsewhere: `the board: ${boardCounts}` }] : []),
    ...(lead ? [leadBlock(lead, now, mc)] : []),
    ...mine.map(({ t, part }) => taskBlock(t, part, now, mc)),
    ...comments,
    ...(state.compact
      ? [{ text: `The channel's history is compacted through #${state.compact.through}: ${inlineText(state.compact.summary, 400)}`, elsewhere: `the compacted history (${mc} compact)` }]
      : []),
  ];
  if (!blocks.length) return null;
  const header = mine.length || lead || comments.length ? HEADER : null;
  const shown: Block[] = [];
  let used = 0;
  for (const block of blocks) {
    const cost = (used ? 1 : (header?.length ?? -1) + 1) + block.text.length;
    if (block.text && used + cost <= max) {
      shown.push(block);
      used += cost;
    }
  }
  const leftOf = () => blocks.filter((b) => !shown.includes(b));
  let text = assemble(header, shown, leftOf(), mc);
  while (text.length > max && shown.length) {
    shown.pop();
    text = assemble(header, shown, leftOf(), mc);
  }
  if (text.length <= max) return text;
  const open = [
    countsText(mine.length + countItems(items, "task"), countItems(items, "question"), mc),
    ...(comments.length ? [`comments on ${many(comments.length, "spec")} (${mc} status)`] : []),
  ].filter((x) => x);
  const counted = open.length ? `Your open work: ${open.join(", ")}` : pointer(mc);
  const pointers = [...(lead ? [`${counted}; your lead checkpoint: ${leadNote(lead, mc)}`] : []), counted, pointer(mc)];
  return pointers.find((p) => p.length <= max) ?? null;
}
