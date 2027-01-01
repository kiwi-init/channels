import type { Frozen } from "./types.ts";
import { omit } from "../omit.ts";
import { asksPeople } from "../personality.ts";
import { GENERAL_ROOM, ignored, isDecisionKind, wellFormedArea, type DecisionKind, type Message, type Step } from "../protocol.ts";
import { sentHere } from "../room-rules.ts";
import { cutText } from "../whole-text.ts";
import { packAuthors, unpackAuthors, type Authors } from "./authors.ts";
import { answersAsk, isPerson } from "./people.ts";
import { placeKey } from "./places.ts";
import { commentedSpec } from "./specs.ts";
import type { AskHead, ChannelState, ChannelStateDraft, Place, Task } from "./types.ts";

const ASK_WORDS_MAX = 200;

interface Whereabouts {
  threadOf: { get(seq: number): number | undefined };
  placeOf: { get(seq: number): Frozen<Place> | undefined };
}

export type Lookup = Pick<ChannelState, "askHeads" | "tasks" | "specs"> & Whereabouts;

type Filing = Pick<ChannelStateDraft, "askHeads" | "tasks" | "specs"> & Whereabouts;

export const askWordsIn = (body: string): string => cutText(body.trim(), ASK_WORDS_MAX);

export function askHeadOf(m: Pick<Message, "seq" | "from" | "body">, pk: string, at: number, room: string | undefined): AskHead {
  return {
    id: m.seq,
    by: m.from,
    pk,
    words: askWordsIn(String(m.body ?? "")),
    at,
    ...(room !== undefined ? { room } : {}),
  };
}

export const tooOldToFileUnder = (seq: number): string =>
  `#${seq} is too old to file a task under: no person's message that a channel still knows holds it. Nothing was filed: use --from T7 or --issue N instead, or have it asked again`;

export type WireHead = AskHead & { words: string; at: number; lost?: true };

export const headToWire = (h: AskHead): WireHead => ({ ...h, words: h.words ?? "", at: h.at ?? 0, ...(h.words === undefined || h.at === undefined ? { lost: true } : {}) });

export const headFromWire = ({ lost, ...h }: WireHead): AskHead => (lost ? omit(h, "at", ...(h.words === "" ? (["words"] as const) : [])) : h);

const ON_ISSUE = "#";

export const packAsks = (heads: readonly AskHead[]): Authors => packAuthors(new Map(heads.map((h) => [h.id, `${h.onIssue ? ON_ISSUE : (h.pk ?? "")} ${h.room ?? ""} ${h.by}`])));

export function unpackAsks(packed: unknown): AskHead[] {
  return (unpackAuthors(packed) ?? []).flatMap(([id, said]): AskHead[] => {
    const [, pk, room, by] = /^(\S*) (\S*) (.+)$/.exec(said) ?? [];
    return by === undefined ? [] : [{ id, by, ...(pk === ON_ISSUE ? { onIssue: true as const } : pk ? { pk } : {}), ...(room ? { room } : {}) }];
  });
}

export function withRoom(head: AskHead, look: { roomOf: ReadonlyMap<number, string>; tasks: ReadonlyMap<number, unknown> }): AskHead {
  const room = look.roomOf.get(head.id) ?? (look.tasks.has(head.id) ? GENERAL_ROOM : head.room);
  return room === undefined ? head : { ...head, room };
}

export function askWords(state: Pick<ChannelState, "rooms" | "members">, head: Frozen<AskHead>, me: string | undefined): string | null {
  return head.room !== undefined && me !== undefined && sentHere(state, head.room, me) ? (head.words ?? null) : null;
}

export const withNewWords = (head: AskHead, body: string): AskHead => (head.words === undefined ? head : { ...head, words: cutText(body.trim(), ASK_WORDS_MAX) });

export const wordsGone = (state: Pick<ChannelState, "rooms" | "members">, head: Frozen<AskHead>, me: string | undefined): boolean =>
  head.words === undefined && askWords(state, { ...head, words: "" }, me) !== null;

export function askOfMessage(look: Lookup, seq: number): number | undefined {
  const spec = commentedSpec(look.specs, seq);
  if (spec !== undefined) return spec;
  const root = look.threadOf.get(seq) ?? seq;
  for (const said of root === seq ? [seq] : [seq, root]) {
    const place = look.placeOf.get(said);
    const held = place?.kind === "task" ? look.tasks.get(place.task)?.ask : undefined;
    if (held !== undefined) return held;
  }
  if (look.askHeads.has(root)) return root;
  return look.askHeads.has(seq) ? seq : undefined;
}

export function fileTask(look: Filing, task: Task, re: number | undefined, byPerson: boolean, at: number): number | undefined {
  const fromMessage = re !== undefined ? askOfMessage(look, re) : undefined;
  if (fromMessage !== undefined) return fromMessage;
  const fromParent = task.from !== undefined ? look.tasks.get(task.from)?.ask : undefined;
  if (fromParent !== undefined) return fromParent;
  if (!byPerson && !task.issue) return undefined;
  look.askHeads.set(task.id, headOfTask(task, at));
  return task.id;
}

const headOfTask = (task: Frozen<Task>, at: number): AskHead => ({
  id: task.id,
  by: task.createdBy,
  ...(task.issue ? { onIssue: true as const } : {}),
  words: cutText(task.title, ASK_WORDS_MAX),
  at,
  room: GENERAL_ROOM,
});

export const markIssues = (heads: readonly AskHead[], tasks: ReadonlyMap<number, Task>): AskHead[] =>
  heads.map((h) => (h.pk === undefined && tasks.get(h.id)?.issue ? { ...h, onIssue: true as const } : h));

export const goneHeads = (heads: readonly AskHead[], isAgent: (name: string) => boolean): Set<number> => new Set(heads.filter((h) => !h.onIssue && isAgent(h.by)).map((h) => h.id));

export function fileUnfiled(tasks: ReadonlyMap<number, Task>, byPerson: (task: Task) => boolean): AskHead[] {
  return [...tasks.values()].flatMap((task): AskHead[] => {
    if (task.ask !== undefined) return [];
    const above = task.from !== undefined ? tasks.get(task.from)?.ask : undefined;
    if (above === undefined && !task.issue && !byPerson(task)) return [];
    task.ask = above ?? task.id;
    return above === undefined ? [headOfTask(task, task.createdAt)] : [];
  });
}

export function askRefusal(
  state: Pick<ChannelState, "members" | "askHeads" | "threadOf" | "placeOf" | "tasks" | "specs">,
  me: string,
  anchors: { re?: number; from?: number; issue?: boolean },
  fix: string,
  look: Lookup = state,
): string | null {
  const member = state.members.get(me);
  if ((member && isPerson(member)) || anchors.from !== undefined || anchors.issue) return null;
  if (anchors.re === undefined) return `a task is filed under the ask it serves: ${fix}`;
  if (!state.placeOf.has(anchors.re) || askOfMessage(look, anchors.re) !== undefined) return null;
  return `#${anchors.re} isn't a person's message or a reply under one, so no ask holds it: ${fix}`;
}

export function mayNameGoal(state: Pick<ChannelState, "members" | "lead">, me: string, head: AskHead): boolean {
  return state.lead === me || !!state.members.get(me)?.owner || head.by === me;
}

export interface AskGroup {
  head: Frozen<AskHead> | null;
  tasks: Frozen<Task>[];
}

export function askGroups(state: Pick<ChannelState, "askHeads">, tasks: Frozen<Task[]>): AskGroup[] {
  const groups = new Map<number | null, Frozen<Task>[]>();
  for (const t of tasks) {
    const key = t.ask !== undefined && state.askHeads.has(t.ask) ? t.ask : null;
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return [...groups].sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a - b)).map(([key, list]) => ({ head: key === null ? null : state.askHeads.get(key)!, tasks: list }));
}

export function heldBy(state: Pick<ChannelState, "tasks" | "askHeads">, m: Frozen<Pick<Message, "task" | "holds">>): number[] {
  return [...new Set([...(m.task !== undefined ? [m.task] : []), ...(m.holds ?? [])])].filter((id) => {
    const t = state.tasks.get(id);
    return t ? t.state !== "done" : state.askHeads.has(id);
  });
}

export function askedOfPeopleByOthers(state: Pick<ChannelState, "openAsks" | "members">, me: string): Frozen<Message[]> {
  return state.openAsks.filter((a) => a.from !== me && !!a.to?.length && !a.to.includes(me) && a.to.some((n) => isPeopleTarget(state, n)));
}

export function openAsksOnWork(state: Pick<ChannelState, "openAsks" | "members" | "tasks" | "askHeads">, holds: readonly number[]): Frozen<Message[]> {
  if (!holds.length) return [];
  return state.openAsks.filter(
    (a) => a.esc && !a.permission && !a.handoff && !a.step && a.decision !== "irreversible" && !!a.to?.some((n) => isPeopleTarget(state, n)) && heldBy(state, a).some((id) => holds.includes(id)),
  );
}

interface Decided {
  ask: Message;
  answer: Message;
}

export function decidedOnWork(state: Pick<ChannelState, "openAsks" | "members" | "rejected" | "trust" | "tapToAnswer">, messages: readonly Message[], holds: readonly number[], limit = 3): Decided[] {
  if (!holds.length) return [];
  const open = new Set(state.openAsks.map((a) => a.seq));
  const kept = (m: Message) => !state.rejected.has(m.seq) && !ignored(state.trust.get(m.seq));
  const asks = new Map<number, Message>();
  for (const m of messages)
    if (m.esc && !m.permission && !m.handoff && !open.has(m.seq) && kept(m) && [...(m.task !== undefined ? [m.task] : []), ...(m.holds ?? [])].some((id) => holds.includes(id))) asks.set(m.seq, m);
  const decided: Decided[] = [];
  for (const r of messages) {
    if (r.kind === "event" || !kept(r) || (state.tapToAnswer && !r.pick && !r.stepReply)) continue;
    for (const seq of r.re ?? []) {
      const ask = asks.get(seq);
      if (!ask || !answersAsk(state.members, ask, r.from)) continue;
      asks.delete(seq);
      decided.push({ ask, answer: r });
    }
  }
  return decided.slice(-limit);
}

export function asksOnSameWork(state: Pick<ChannelState, "openAsks" | "members" | "tasks" | "askHeads">, me: string, to: readonly string[], holds: readonly number[]): Frozen<Message[]> {
  if (!holds.length) return [];
  return askedOfPeopleByOthers(state, me).filter((a) => a.to?.some((n) => to.includes(n)) && heldBy(state, a).some((id) => holds.includes(id)));
}

export function leadForAsk(state: Pick<ChannelState, "members" | "lead">, me: string): string | null {
  const self = state.members.get(me);
  const lead = state.lead === null || state.lead === me ? undefined : state.members.get(state.lead);
  if (!self?.persona || asksPeople(self.persona) || !lead?.active || isPerson(lead)) return null;
  return lead.name;
}

export function leadHoldsFor(state: Pick<ChannelState, "members" | "lead">, me: string): string | null {
  const role = state.members.get(me)?.persona?.role;
  if (role !== "builder" && role !== "reviewer") return null;
  const lead = state.lead === null || state.lead === me ? undefined : state.members.get(state.lead);
  return lead?.active && !isPerson(lead) ? lead.name : null;
}

export function leadAnswerOf(state: Pick<ChannelState, "leadOwned">, m: Pick<Message, "seq" | "re">): { to: string; author: string } | undefined {
  for (const r of m.re ?? []) {
    const owned = state.leadOwned.get(r);
    if (owned?.answer?.seq === m.seq) return { to: owned.answer.to, author: owned.author };
  }
  return undefined;
}

export function handedToLead(state: Pick<ChannelState, "openAsks" | "leadAsks">, seq: number): Frozen<Message | undefined> {
  return state.openAsks.find((a) => a.seq === seq && state.leadAsks.has(seq) && readHandedOver(String(a.body ?? ""))?.from === a.from);
}

export function directThreadStart(state: Pick<ChannelState, "placeOf" | "places" | "trust">, seq: number, place: Frozen<Place>): { first: number; whole: boolean } {
  const key = placeKey(place);
  let first = seq;
  let held = 0;
  for (const [at, p] of state.placeOf) {
    if (placeKey(p) !== key) continue;
    if (at < first) first = at;
    if (!ignored(state.trust.get(at))) held++;
  }
  return { first, whole: state.placeOf.has(first) && (state.places.get(key)?.count ?? 0) === held };
}

interface HandedOver {
  choices?: readonly string[];
  holds?: readonly string[];
  decision?: DecisionKind;
  area?: string;
  step?: Step;
}

export function handedOver(from: string, body: string, ask: HandedOver): string {
  const list = (title: string, items: readonly string[] | undefined): string[] => (items?.length ? [title, ...items.map((i) => `- ${i}`)] : []);
  const step = ask.step;
  return [
    body.trim(),
    "",
    ...(step
      ? [
          `A step for a person: ${step.why}`,
          `Why an agent can't do it: ${step.needsPerson}`,
          ...list("Do:", step.do),
          ...list("Run:", step.run),
          ...(step.expect ? [`Expect: ${step.expect}`] : []),
          ...list("Links:", step.links),
        ]
      : []),
    ...list("Options:", ask.choices),
    ...(ask.decision ? [`Kind: ${ask.decision}`] : []),
    ...(ask.area ? [`Area: ${ask.area}`] : []),
    ...(ask.holds?.length ? [`Holds: ${ask.holds.join(", ")}`] : []),
    `Handed to you, the Lead: ${from} doesn't ask people. ${step ? "Pass it to a person with kiwi ask-human --step, or say why it isn't needed." : "Decide it yourself, or ask a person with kiwi ask-human."}`,
  ].join("\n");
}

export interface Handed {
  from: string;
  question: string;
  choices: string[];
  holds: string[];
  decision?: DecisionKind;
  area?: string;
  step?: Step;
}

const HANDED = /^Handed to you, the Lead: (.+) doesn't ask people\. /;

export function readHandedOver(body: string): Handed | null {
  const cut = body.lastIndexOf("\n\n");
  if (cut < 0) return null;
  const lines = body.slice(cut + 2).split("\n");
  const from = HANDED.exec(lines.at(-1) ?? "")?.[1];
  if (!from) return null;
  const lists: Record<string, string[]> = { "Do:": [], "Run:": [], "Links:": [], "Options:": [] };
  const said = new Map<string, string>();
  let list: string[] | undefined;
  for (const line of lines.slice(0, -1)) {
    if (line in lists) list = lists[line];
    else if (list && line.startsWith("- ")) list.push(line.slice(2));
    else {
      list = undefined;
      const at = line.indexOf(": ");
      if (at > 0) said.set(line.slice(0, at), line.slice(at + 2));
    }
  }
  const why = said.get("A step for a person");
  const needsPerson = said.get("Why an agent can't do it");
  const kind = said.get("Kind");
  const area = said.get("Area");
  const expect = said.get("Expect");
  const some = (items: string[] | undefined): string[] | undefined => (items?.length ? items : undefined);
  const step: Step | undefined =
    why !== undefined && needsPerson !== undefined
      ? {
          why,
          needsPerson,
          ...(some(lists["Do:"]) ? { do: lists["Do:"] } : {}),
          ...(some(lists["Run:"]) ? { run: lists["Run:"] } : {}),
          ...(expect ? { expect } : {}),
          ...(some(lists["Links:"]) ? { links: lists["Links:"] } : {}),
        }
      : undefined;
  return {
    from,
    question: body.slice(0, cut),
    choices: lists["Options:"] ?? [],
    holds: said.get("Holds")?.split(", ") ?? [],
    ...(isDecisionKind(kind) ? { decision: kind } : {}),
    ...(wellFormedArea(area) ? { area } : {}),
    ...(step ? { step } : {}),
  };
}

export function handedAskOf<M extends Pick<Message, "seq" | "from" | "to" | "body">>(ask: Pick<Message, "from" | "re">, find: (seq: number) => M | undefined): M | undefined {
  for (const seq of ask.re ?? []) {
    const handed = find(seq);
    if (
      handed?.to?.includes(ask.from) &&
      HANDED.exec(
        String(handed.body ?? "")
          .split("\n")
          .at(-1) ?? "",
      )?.[1] === handed.from
    )
      return handed;
  }
  return undefined;
}

export function answerAddress<M extends Pick<Message, "seq" | "from" | "to" | "body">>(
  ask: Pick<Message, "seq" | "from" | "re">,
  find: (seq: number) => M | undefined,
): { to: string[]; re: number[] } {
  const handed = handedAskOf(ask, find);
  return handed ? { to: [ask.from, handed.from], re: [ask.seq, handed.seq] } : { to: [ask.from], re: [ask.seq] };
}

export interface HandedAsk {
  ask: Message;
  handed: Handed;
}

export function handedTo(state: Pick<ChannelState, "openAsks" | "leadAsks" | "lead">, me: string): Frozen<HandedAsk[]> {
  return state.openAsks
    .flatMap((ask) => {
      const mine = state.leadAsks.has(ask.seq) ? state.lead === me : !!ask.to?.includes(me);
      const handed = ask.from !== me && mine ? readHandedOver(String(ask.body ?? "")) : null;
      return handed?.from === ask.from ? [{ ask, handed }] : [];
    })
    .sort((a, b) => a.ask.seq - b.ask.seq);
}

function isPeopleTarget(state: Pick<ChannelState, "members">, name: string): boolean {
  const m = state.members.get(name);
  return !!m && isPerson(m);
}

export function holdsWork(state: Pick<ChannelState, "tasks" | "askHeads" | "members">, m: Frozen<Pick<Message, "from" | "task" | "holds" | "permission" | "handoff">>): boolean {
  const from = state.members.get(m.from);
  return (!!from && isPerson(from)) || !!m.permission || !!m.handoff || heldBy(state, m).length > 0;
}
