import {
  editable,
  EVENT_OPS_VERSION,
  FOLD_RULES,
  GENERAL_ROOM,
  GITHUB_CLOSED_KEEP_MS,
  HANDOVER_CHECKPOINT_OPS,
  ignored,
  isOverlay,
  overlaid,
  MAX_GOAL_NAME,
  MAX_ROOMS,
  POWERS,
  powerChange,
  ROOM_ID_RE,
  type Event as WireEvent,
  type Message,
  type Power,
  type Trust,
} from "../protocol.ts";
import { DELETED } from "../as-kept.ts";
import { inlineText } from "../names.ts";
import { canPost, refusal, scopesOf, type Scope } from "../scopes.ts";
import { applyEvent, type FoldCtx } from "./fold-events.ts";
import { allowedOnHold, answersAsk, answersLeadAsk, answersLeadOwned, escalationTargets, isLeadRole, isPerson, LEAD, MAIN_LEAD_ONLY, ON_HOLD, sameAuthor } from "./people.ts";
import { answerChecks, checkFrom, closeCheck, openCheck, replaceRefusal, type CheckState } from "./checks.ts";
import { checkAnswered, checkClosed, checkStep, migrateChecks, questionAnswered, questionWatched, seedSteps } from "./landing-steps.ts";
import { choiceIn } from "../checks.ts";
import { stepsOfThen, waitFromOlder, type LandingStep } from "../steps.ts";
import { omit } from "../omit.ts";
import { lookupIn, MAIN, packPlaces, placeOfMessage, roomOfNew, summarize, unpackPlaces, type Whereabouts } from "./places.ts";
import { rootOf, SHUT, shutTo } from "../room-rules.ts";
import { askHeadOf, askWordsIn, askOfMessage, fileTask, fileUnfiled, goneHeads, markIssues, packAsks, readHandedOver, unpackAsks, withRoom } from "./asks.ts";
import { handoverCheckpointRefusal } from "./lead.ts";
import { cancelledWithSpec, closesOnItsOwn, foldSpec, noteSpecComment, specGate, withTitleOnly } from "./specs.ts";
import { backToReview, checkChangeRefusal, closeCancelled, landingTouchedByAsk, landingTouchedByClose, taskId } from "./tasks.ts";
import { linkSafe, mergedBeforeFrom, mergedBeforeOf, prKey, releasesFrom, repoKey, runKey, type GithubPr } from "./github.ts";
import { prLinks, tasksNamedBy } from "../prs.ts";
import { reposOf } from "./repos.ts";
import { namedByNumber, roomName, specRoom, specRoomId } from "./rooms.ts";
import { settle, type LeftLine } from "./leases.ts";
import { eventCounts, messageCounts } from "./assignments.ts";
import { nudge, QUIET_MS, roll, rolled, tick, timedStep, waitEndedBy, wakeGot, type ClockView } from "./clocks.ts";

const CLOCK_BLIND_OPS: ReadonlySet<string> = new Set([
  "hello",
  "card",
  "picture.set",
  "react",
  "msg.edit",
  "msg.delete",
  "fact.set",
  "fact.del",
  "lease.take",
  "lease.free",
  "doc.open",
  "turn",
  "spec.set",
  "spec.ready",
  "spec.unready",
  "spec.approve",
  "spec.result",
  "spec.delete",
  "ask.name",
  "ask.close",
  "github.rules",
  "github.release",
  "compact",
  "compact.propose",
]);
import { carriedPersona } from "../personality.ts";
import { permissionAnswer } from "../permission-answers.ts";
import type {
  AskHead,
  ChannelState,
  ChannelStateDraft,
  Edit,
  Fact,
  FoldBase,
  FoldMember,
  GuardFloor,
  Lease,
  Nickname,
  PersonaLead,
  Place,
  Reaction,
  Room,
  RoomsFloor,
  Roster,
  SecretRoom,
  Spec,
  Standby,
  LeadCheckpoint,
  LeadAsk,
  LeadOwned,
  Task,
  StepQuestion,
  Duty,
  DutyNote,
} from "./types.ts";
import { inRoom } from "../room-rules.ts";
import { keptOffDuty, newlyTicked, saidIn, saidNow } from "./duty-notes.ts";
import { packAuthors, unpackAuthors } from "./authors.ts";
import { olderEditsIn, packEdits } from "./older-edits.ts";
import { same } from "./same.ts";

const STALE_MS = 24 * 3_600_000;
const SENT_WINDOW_MS = 2 * STALE_MS;
const KEEP_SEQS = 5_000;
const LOST: Whereabouts = { place: MAIN, room: null };
const SENT_CAP = 3_000;
const RUN_RULES = 25;
const STEP_RULES = 27;
const ISSUE_MARK_RULES = 40;
const NOT_IN_ROOM = "a reaction, an edit or a deletion in a members-only room is for a message in that room";
const CHECK_IN_ROOM = "a check is asked where everybody can see it, not in a members-only room";
const GATELESS_RULES = 28;
const WAIT_KIND_RULES = 34;
const closedLongAgo = (at: number, hw: number) => hw - at > GITHUB_CLOSED_KEEP_MS;

type BaseTask = FoldBase["tasks"][number];

function withoutGate(t: BaseTask): Task {
  const rest = omit(t, "then", "landed");
  return rest.run ? { ...rest, run: { id: rest.run.id, seq: rest.run.seq, by: rest.run.by } } : rest;
}

function taskFrom(rules: number, t: BaseTask): Task {
  const gateless: Task = rules < GATELESS_RULES ? withoutGate(t) : t;
  const task: Task = rules < WAIT_KIND_RULES && gateless.steps ? { ...gateless, steps: gateless.steps.map(stepFromOlder) } : gateless;
  if (rules < STEP_RULES && t.then && !task.steps && task.state !== "done") seedSteps(task, stepsOfThen(t.then), "then");
  return task;
}

function stepFromOlder(step: LandingStep): LandingStep {
  const wait = waitFromOlder(step.wait);
  return wait ? { ...step, wait } : omit(step, "wait");
}

function idHash(id: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

const card = (t: Task): Task => ({ ...omit(t, "detail", "from", "areas", "touched", "source", "posters", "past"), notes: [], rounds: t.rounds.slice(-1) });

function earlierParent(m: Message): number | undefined {
  const parent = m.re?.[0];
  return parent !== undefined && parent < m.seq ? parent : undefined;
}

function touch(task: Task | undefined, name: string, at: number): void {
  if (task && (task.touched?.[name] ?? 0) < at) task.touched = { ...task.touched, [name]: at };
}

const PASSED_ASKS_KEPT = 500;

export function fold(
  messages: Message[],
  roster: Roster,
  now = Date.now(),
  roomsFloor?: RoomsFloor | null,
  guardFloor?: GuardFloor | null,
  given?: FoldBase | null,
  keep?: (base: FoldBase) => void,
): ChannelState {
  return folding(messages, roster, now, roomsFloor, guardFloor, given, keep, true);
}

function folding(
  messages: Message[],
  roster: Roster,
  now: number,
  roomsFloor: RoomsFloor | null | undefined,
  guardFloor: GuardFloor | null | undefined,
  given: FoldBase | null | undefined,
  keep: ((base: FoldBase) => void) | undefined,
  lookAhead: boolean,
): ChannelStateDraft {
  return cursor(messages, roster, roomsFloor, guardFloor, given, lookAhead).finish(now, keep);
}

type Floor = { pk: string; scopes: Scope[]; since: number };
type RoleFloor = { name: string; pk: string; role: string | null; about?: string | null; since: number };
type GuardFloors = { charter: GuardFloor["charter"] | null; hold: GuardFloor["hold"] | null; repos: GuardFloor["repos"] | null };
type Guarded = { charter: ChannelStateDraft["charter"]; hold: ChannelStateDraft["hold"]; repos: string[] };

function setRoleIn(members: Map<string, FoldMember>, lead: string | null, target: FoldMember, role: string | null, about: string | null | undefined): string | null {
  const leads = isLeadRole(role ?? undefined);
  let next = lead;
  if (leads) {
    const was = lead && members.get(lead);
    if (was && was !== target) was.role = undefined;
    next = target.name;
  } else if (lead === target.name) next = null;
  target.role = leads ? LEAD : role || undefined;
  if (about !== undefined) target.about = about || undefined;
  return next;
}

function drainFloors(floors: Floor[], scopesByKey: Map<string, Scope[]>, seq: number): void {
  while (floors.length && floors[0]!.since < seq) {
    const f = floors.shift()!;
    scopesByKey.set(f.pk, f.scopes);
  }
}

function drainRoleFloors(floors: RoleFloor[], members: Map<string, FoldMember>, lead: string | null, seq: number): string | null {
  let next = lead;
  while (floors.length && floors[0]!.since < seq) {
    const f = floors.shift()!;
    const target = members.get(f.name);
    if (target?.pk === f.pk) next = setRoleIn(members, next, target, f.role, f.about);
  }
  return next;
}

function drainGuard(floors: GuardFloors, out: Guarded, seq: number, ownerName: string): void {
  if (floors.charter && floors.charter.since < seq) {
    out.charter = floors.charter.text ? { text: floors.charter.text, by: ownerName, at: out.charter?.at ?? 0 } : null;
    floors.charter = null;
  }
  if (floors.hold && floors.hold.since < seq) {
    out.hold = floors.hold.on ? { ...(floors.hold.note ? { note: floors.hold.note } : {}), by: ownerName, at: out.hold?.at ?? 0 } : null;
    floors.hold = null;
  }
  if (floors.repos && floors.repos.since < seq) {
    out.repos = reposOf(floors.repos.list);
    floors.repos = null;
  }
}

interface Inner {
  maps: Record<string, Map<unknown, unknown>>;
  from: FoldBase | null;
  stepped: readonly Message[];
  stillOpen: (m: Message) => boolean;
  scopesByKey: Map<string, Scope[]>;
  floors: Floor[];
  roleFloors: RoleFloor[];
  lead: string | null;
  guards: GuardFloors;
  ctx: FoldCtx;
  placesBefore: NonNullable<FoldBase["placesBefore"]>;
  specsOnly: ChannelStateDraft["specsOnly"];
  duty: Duty | null;
  checkpoint: LeadCheckpoint | null;
  dutyLeft: ReadonlyMap<string, number>;
  dutyNotes: readonly DutyNote[];
  standbys: ReadonlyMap<string, Standby>;
  leadAsks: ReadonlyMap<number, LeadAsk>;
  leadOwned: ReadonlyMap<number, LeadOwned>;
  shownLead: (home: string | null) => string | null;
  shownDuty: () => Duty | null;
  dutySeq: () => number;
  head: number;
  seen: Set<number>;
  forward: Set<number>;
  askers: Map<number, string>;
  decisions: Set<number>;
  finalize: (v: Finishing, at: number) => string | null;
  step: (m: Message) => void;
  at: (now: number) => void;
}

export interface Cursor {
  finish(now: number, keep: ((base: FoldBase) => void) | undefined): ChannelStateDraft;
  inner(): Inner;
}

export type MakeMap = (entries?: Iterable<readonly [unknown, unknown]> | null) => Map<unknown, unknown>;

export function cursor(
  messages: Message[],
  roster: Roster,
  roomsFloor: RoomsFloor | null | undefined,
  guardFloor: GuardFloor | null | undefined,
  given: FoldBase | null | undefined,
  lookAhead: boolean,
  make: MakeMap = (entries) => new Map(entries),
): Cursor {
  const shown = <K, V>(entries?: Iterable<readonly [K, V]> | null): Map<K, V> => make(entries) as Map<K, V>;
  let now = 0;
  const forward = new Set<number>();
  const from = given ? structuredClone(given) : null;
  const after = from?.n ?? -1;
  const ahead = <F extends { since: number }>(f: F | null | undefined): F | null => (f && f.since >= after ? f : null);
  const members = shown<string, FoldMember>();
  const signed = new Set(roster.filter((r) => r.persona && r.kind !== "computer").map((r) => r.name));
  for (const r of [...roster].sort((a, b) => Number(a.active) - Number(b.active))) {
    if (r.kind === "computer") continue;
    members.set(r.name, {
      name: r.name,
      pk: r.pk,
      role: r.role,
      about: r.about,
      kind: r.kind,
      display: r.display,
      sponsor: r.sponsor,
      color: r.color,
      scopes: scopesOf(r),
      ...(r.runs ? { runs: r.runs } : {}),
      ...(r.persona ? { persona: r.persona } : {}),
      ...(r.addsAgents && r.kind === "human" && !r.owner ? { addsAgents: true } : {}),
      ...(r.answersDecisions && r.kind === "human" && !r.owner ? { answersDecisions: true } : {}),
      ...(r.managesAgents && r.kind === "human" && !r.owner ? { managesAgents: true } : {}),
      owner: r.owner,
      joined: r.at,
      lastSeen: r.at,
      messages: 0,
      active: r.active,
    });
  }
  const worn = new Set<string>();
  for (const m of [...members.values()].filter((x) => x.active && isPerson(x)).sort((a, b) => a.joined - b.joined)) {
    if (m.color && worn.has(m.color)) m.color = undefined;
    else if (m.color) worn.add(m.color);
  }
  let lead: string | null = null;
  for (const m of [...members.values()].filter((x) => x.active && isLeadRole(x.role)).sort((a, b) => a.joined - b.joined)) {
    if (lead) m.role = undefined;
    else {
      m.role = LEAD;
      lead = m.name;
    }
  }
  if (from) {
    const prior = new Map(from.members.map((p) => [p.name, p]));
    lead = from.lead;
    for (const m of [...members.values()].sort((a, b) => a.joined - b.joined)) {
      const p = prior.get(m.name);
      if (!p) {
        if (m.active && isLeadRole(m.role)) {
          if (lead && lead !== m.name) m.role = undefined;
          else {
            m.role = LEAD;
            lead = m.name;
          }
        }
        continue;
      }
      m.role = p.role;
      m.about = p.about;
      m.color = p.color;
      if (p.picture) m.picture = p.picture;
      if (p.card) m.card = p.card;
      m.lastSeen = Math.max(m.lastSeen, p.lastSeen);
      m.messages = p.messages;
      if (p.ops) m.ops = { ...p.ops };
      if (p.reset) m.reset = p.reset;
    }
  }
  const ownerName = [...members.values()].find((x) => x.owner)?.name ?? "owner";
  const guards: GuardFloors = { charter: ahead(guardFloor?.charter), hold: ahead(guardFloor?.hold), repos: ahead(guardFloor?.repos) };
  const passGuard = (seq: number) => drainGuard(guards, ctx, seq, ownerName);
  const keysByName = new Map<string, Set<string>>();
  for (const r of roster) {
    let set = keysByName.get(r.name);
    if (!set) keysByName.set(r.name, (set = new Set()));
    set.add(r.pk);
  }
  const seats = roster.filter((r) => r.kind !== "computer");
  const seatsOf = new Map<string, Roster>();
  for (const r of seats) seatsOf.set(r.name, [...(seatsOf.get(r.name) ?? []), r]);
  const personaLead = new Map<string, PersonaLead>(from?.leadKeys ?? from?.personaLeads?.flatMap(([name, was]) => (seatsOf.get(name) ?? []).map((r): [string, PersonaLead] => [r.pk, was])));
  const leadChanges = lookAhead
    ? messages.flatMap((m) => (m.seq > after && m.ev?.op === "scope.set" && m.ev.wasLead !== undefined && !personaLead.has(m.ev.pk) ? [{ seq: m.seq, pk: m.ev.pk, was: m.ev.wasLead }] : []))
    : [];
  const powers = new Map<string, Partial<Record<Power, boolean>>>(from?.powers?.map(([name, p]) => [name, { ...p }]));
  const powerChanges = lookAhead
    ? messages.flatMap((m) => {
        if (m.seq <= after || m.ev?.op !== "power.set") return [];
        const { power } = powerChange(m.ev);
        return powers.get(m.ev.pk)?.[power] === undefined ? [{ seq: m.seq, pk: m.ev.pk, power, was: m.ev.was }] : [];
      })
    : [];
  if (leadChanges.length || powerChanges.length) {
    const accepted = folding(messages, roster, now, roomsFloor, guardFloor, given, undefined, false);
    const took = (seq: number) => accepted.trust.get(seq) === "verified" && !accepted.rejected.has(seq);
    for (const c of leadChanges) if (!personaLead.has(c.pk) && took(c.seq)) personaLead.set(c.pk, c.was);
    for (const c of powerChanges) if (powers.get(c.pk)?.[c.power] === undefined && took(c.seq)) powers.set(c.pk, { ...powers.get(c.pk), [c.power]: c.was });
  }
  const recordOf = new Map(roster.map((r) => [r.pk, r]));
  const held = (pk: string, power: Power): boolean => powers.get(pk)?.[power] ?? !!recordOf.get(pk)?.[power];
  const empower = (member: FoldMember, pk: string): void => {
    if (member.kind !== "human" || member.owner) return;
    for (const power of POWERS)
      if (held(pk, power)) member[power] = true;
      else delete member[power];
  };
  for (const member of members.values()) empower(member, member.pk);
  let duty: Duty | null = from?.duty ?? null;
  let checkpoint: LeadCheckpoint | null = from?.checkpoint ?? null;
  const dutyLeft = new Map<string, number>(from?.offDuty?.left);
  let dutyNotes = saidNow(from?.offDuty?.notes ?? [], new Map(from?.deleted), new Map(from?.edits));
  const dutyNote = (note: DutyNote): void => void (dutyLeft.size && dutyNotes.push(note));
  const closedNote = (task: Pick<Task, "id" | "title">, seq: number): void => dutyNote({ kind: "closed", task: task.id, title: task.title, seq });
  const standbys = new Map<string, Standby>(from?.standbys);
  const leadAsks = new Map<number, LeadAsk>(from?.leadAsks);
  const leadOwned = new Map<number, LeadOwned>(from?.leadOwned);
  const trusted = (pk: string, member: FoldMember): boolean => member.kind === "human" && !member.owner && canPost(scopesByKey.get(pk) ?? []) && POWERS.every((p) => held(pk, p));
  const signedLeads = (seat: Pick<Roster[number], "pk" | "name" | "persona">): boolean => {
    const logged = personaLead.get(seat.pk);
    return typeof logged === "boolean" ? logged : signed.has(seat.name) && seat.persona?.role === "lead";
  };
  const homeLeads = (member: FoldMember): boolean => isLeadRole(member.role) || signedLeads(recordOf.get(stepKey) ?? member);
  const leads = (member: FoldMember): boolean => {
    if (member.owner) return true;
    if (!duty) return homeLeads(member);
    return member.name === duty.lead && (duty.pk === undefined || duty.pk === stepKey);
  };
  const scopesByKey = new Map<string, Scope[]>();
  for (const r of roster) scopesByKey.set(r.pk, scopesOf(r));
  for (const [pk, scopes] of from?.scopesByKey ?? []) scopesByKey.set(pk, scopes);
  const floors: Floor[] = roster
    .filter((r) => r.later && !r.owner && !!ahead(r.later))
    .map((r) => ({ pk: r.pk, ...r.later! }))
    .sort((a, b) => a.since - b.since);
  const passFloors = (seq: number) => drainFloors(floors, scopesByKey, seq);
  const scopeSets = shown<string, { seq: number; scopes: Scope[] }>(from?.scopeSets);
  const roleSets = shown<string, { seq: number; role: string | null; about?: string | null }>(from?.roleSets);
  const gone = shown<string, number>(from?.gone);
  const listed = new Map([...members].map(([name, m]) => [name, m.active]));
  for (const m of members.values()) m.active = m.owner || !gone.has(m.pk);
  const nicknames = shown<string, Nickname>(from?.nicknames);
  for (const m of members.values()) {
    const nick = isPerson(m) ? undefined : nicknames.get(m.pk);
    if (nick) m.display = nick.nickname ?? undefined;
  }
  const setRole = (target: FoldMember, role: string | null, about: string | null | undefined) => {
    lead = setRoleIn(members, lead, target, role, about);
  };
  const roleFloors: RoleFloor[] = roster
    .filter((r) => r.laterRole && !r.owner && r.active && !!ahead(r.laterRole))
    .map((r) => ({ name: r.name, pk: r.pk, ...r.laterRole! }))
    .sort((a, b) => a.since - b.since);
  const passRoleFloors = (seq: number) => {
    lead = drainRoleFloors(roleFloors, members, lead, seq);
  };
  const baseRules = from?.rules ?? 0;
  const runsKept = !!from && baseRules >= RUN_RULES;
  const stepless = !!from && baseRules < STEP_RULES;
  const tasks = shown<number, Task>(from?.tasks.map((t) => [t.id, taskFrom(baseRules, t)]));
  const facts = shown<string, Fact>(from?.facts.map((f) => [f.key, f]));
  const docs = shown<string, string>(from?.docs);
  const leases = shown<string, Lease>(from?.leases.map((l) => [l.name, l]));
  const reactions = shown<number, Map<string, Reaction>>(from?.reactions.map(([seq, by]) => [seq, new Map(by)]));
  const reactSeqs = new Set<number>(from?.reactSeqs);
  const chatBy = shown<number, string>(unpackAuthors(from?.authors) ?? from?.chatBy);
  const edits = shown<number, Edit>(from?.edits);
  const editsThen = olderEditsIn(from);
  const olderEdits = shown<number, number>(editsThen);
  const deleted = shown<number, number>(from?.deleted);
  let skipped = from?.skipped === true;
  const trust = shown<number, Trust>(from?.trust);
  const rejected = shown<number, string>(from?.rejected);
  const sent = new Map<string, number>();
  const sentAt = new Map<string, number>();
  const queue = new Map<string, string>();
  const sentFloors = new Map<string, number>(from?.sentFloors);
  const old = new Map<number, number>(from?.oldSent?.map(([seq, hash]) => [hash, seq]));
  for (const [id, seq, ts, k] of from?.sent ?? []) {
    const pk = from?.sentKeys?.[k ?? -1];
    if (pk === undefined || ts === undefined) {
      old.set(idHash(id), seq);
      continue;
    }
    sent.set(id, seq);
    sentAt.set(id, ts);
    queue.set(id, pk);
  }
  let hw = from?.hw ?? 0;
  const placesBefore = from?.placesBefore ?? [];
  const askAt = new Map<number, Message>(from?.asks.map((a) => [a.seq, a]));
  const counts = (ask: number, name: string): boolean => {
    const asked = askAt.get(ask);
    return !!asked && answersAsk(members, asked, name);
  };
  const answered = new Map<number, Set<string>>(from?.answered.map(([seq, by]) => [seq, new Set(from.leadKeys ? by : by.filter((name) => counts(seq, name)))]));
  const closedAsks = new Set<number>();
  const baseAsks = new Set(from?.asks.map((a) => a.seq));
  const askers = new Map([
    ...(unpackAuthors(from?.askedBy) ?? []),
    ...[...(from?.asks ?? []), ...messages].flatMap((a): [number, string][] =>
      (a.kind === "ask" || a.kind === "blocking") && !a.permission && (!a.sealed || baseAsks.has(a.seq)) ? [[a.seq, a.from]] : [],
    ),
  ]);
  const decisions = new Set([...(from?.asks ?? []), ...messages].flatMap((a): number[] => ((a.kind === "ask" || a.kind === "blocking") && a.esc && !a.permission ? [a.seq] : [])));
  const settledBy = new Map<number, Set<string>>();
  const holding: Message[] = (from?.asks ?? []).filter((a) => !!a.holds?.length && !a.permission && !a.sealed);
  const holdsOf = new Map(holding.map((a): [number, number[]] => [a.seq, a.holds ?? []]));
  const timed = new Set<number>();
  const permReplies = new Map<number, Message[]>();
  const permBySeq = new Map<number, Message>();
  const threadOf = shown<number, number>(from?.threadOf);
  const threadPeople = shown<number, Set<string>>(from?.threadPeople.map(([seq, people]) => [seq, new Set(people)]));
  const roomOf = shown<number, string>(from?.roomOf);
  let unpacked: Map<number, Whereabouts> | undefined;
  const older = (): Map<number, Whereabouts> => (unpacked ??= unpackPlaces(from?.olderPlaces));
  const asPlaced = (m: Message): Message => {
    const parent = earlierParent(m);
    const isApart = parent !== undefined && m.room !== undefined && !!rooms.get(m.room)?.members && roomAt(parent) !== m.room;
    return isApart ? omit(m, "re") : m;
  };
  const closedRoomOf = (m: Message): string | undefined => {
    const room = roomOf.get(m.seq) ?? m.room;
    return room !== undefined && rooms.get(room)?.members ? room : undefined;
  };
  const answersOf = (m: Message): readonly number[] => {
    const closed = closedRoomOf(m);
    return closed === undefined ? (m.re ?? []) : (m.re ?? []).filter((r) => roomAt(r) === closed);
  };
  const roomThatCounts = (seq: number): string | undefined => {
    const room = roomAt(seq);
    return room !== undefined && secret.has(room) && trust.get(seq) === "refused" ? undefined : room;
  };
  const reachesOut = (m: Message, seq: number): boolean => m.sealed !== undefined && seq !== m.seq && roomThatCounts(seq) !== m.sealed.room;
  const inThread = (m: Message): Message => {
    const placed = asPlaced(m);
    const parent = placed === m ? undefined : earlierParent(m);
    return parent !== undefined && placeAt(parent)?.kind === "task" ? m : placed;
  };
  const roomsKeptAfter = from ? from.n - KEEP_SEQS : 0;
  const roomUnknown = new Set<number>(from?.roomUnknown);
  const lostRoom = (seq: number): boolean => roomUnknown.has(seq) || (seq <= roomsKeptAfter && !roomOf.has(seq) && !tasks.has(seq) && (older().get(seq) ?? LOST).room === null);
  const asPerson = (name: string): boolean | undefined => {
    const member = members.get(name);
    return member && isPerson(member);
  };
  const savedHeads = [...unpackAsks(from?.olderAsks), ...(from?.askHeads ?? [])];
  const heads = baseRules < ISSUE_MARK_RULES ? markIssues(savedHeads, tasks) : savedHeads;
  const goneAsks = goneHeads(heads, (by) => asPerson(by) === false);
  for (const t of tasks.values()) if (t.ask !== undefined && goneAsks.has(t.ask)) delete t.ask;
  const unfiled = fileUnfiled(tasks, (t) => asPerson(t.createdBy) === true);
  const worded = (h: AskHead): AskHead => {
    const edit = edits.get(h.id);
    return deleted.has(h.id) ? { ...h, words: DELETED } : edit ? { ...h, words: askWordsIn(edit.body) } : h;
  };
  const askHeads = shown<number, AskHead>(
    heads
      .filter((h) => !goneAsks.has(h.id))
      .concat(unfiled)
      .sort((a, b) => a.id - b.id)
      .map((h) => [h.id, withRoom(worded(h), { roomOf, tasks })]),
  );
  const specs = shown<number, Spec>(from?.specs?.filter((sp) => !goneAsks.has(sp.ask)).map((sp) => [sp.ask, sp]));
  if (stepless) migrateChecks(tasks, new Map(from?.checks?.map((c) => [c.seq, c])));
  const checks = shown<number, CheckState>(from?.checks?.map((c) => [c.seq, checkFrom(c)]));
  const questions = new Map<number, StepQuestion>(from?.stepQuestions?.map((q) => [q.seq, q]));
  const passedAsks = new Map<number, string>(from?.passedAsks);
  const closeOnItsOwn = (ask: number, m: Pick<Message, "seq" | "from">, at: number): void => {
    const spec = specs.get(ask);
    if (spec && closesOnItsOwn({ tasks }, spec)) specs.set(ask, { ...spec, result: { seq: m.seq, by: m.from, at, verdict: "accepted", auto: true } });
  };
  let specsOnly = from?.specsOnly ?? null;
  let head = from?.n ?? 0;

  const known = new Map<string, Room>(from?.rooms.map((r) => [r.id, r]));
  const rooms = shown<string, Room>([[GENERAL_ROOM, known.get(GENERAL_ROOM) ?? { id: GENERAL_ROOM, name: GENERAL_ROOM, createdBy: null, at: 0 }]]);
  const roomsSince = roomsFloor?.since ?? -1;
  const secret = shown<string, SecretRoom>(from?.secret?.map(([id, r]): [string, SecretRoom] => [id, { ...r }]));
  for (const r of ahead(roomsFloor)?.list ?? []) {
    const name = roomName(r.name);
    if (!ROOM_ID_RE.test(r.id) || !name || ([...rooms.values()].filter((x) => x.spec === undefined).length >= MAX_ROOMS && !rooms.has(r.id))) continue;
    rooms.set(r.id, { ...(rooms.get(r.id) ?? known.get(r.id) ?? { id: r.id, createdBy: null, at: 0 }), name });
  }
  for (const [id, r] of known) if (!rooms.has(id)) rooms.set(id, namedByNumber(r));
  const nameTaken = (name: string, except?: string) => [...rooms.values()].some((r) => r.id !== except && !r.members && r.spec === undefined && r.name.toLowerCase() === name.toLowerCase());
  const placeOf = shown<number, Place>(from?.placeOf);
  const { placeAt, roomAt, topOf } = lookupIn<Place>({ placeOf, roomOf, threadOf, specs }, older);
  const filed = { askHeads, threadOf: { get: topOf }, placeOf: { get: placeAt }, tasks, specs };
  const openSpecRoom = (ask: number, by: string, at: number) => {
    const spec = specs.get(ask);
    if (!spec || spec.room || (roomAt(ask) ?? GENERAL_ROOM) !== GENERAL_ROOM || (placeAt(ask) ?? MAIN).kind !== "main") return;
    const room = rooms.get(specRoomId(ask)) ?? specRoom(ask, by, at);
    rooms.set(room.id, room);
    specs.set(ask, { ...spec, room: room.id });
  };
  const lineLeft: [number, number][] = [];
  const lastEnds = (ends: [number, number][]): Map<number, number> => {
    const last = new Map<number, number>();
    for (const [id, when] of ends) last.set(id, Math.max(when, last.get(id) ?? when));
    return last;
  };
  const leftLine: LeftLine = (q, when) => {
    if (q.task !== undefined) lineLeft.push([q.task, when]);
  };
  const ctx: FoldCtx = {
    members,
    signed,
    personaLead,
    powers,
    held,
    trusted,
    leads,
    onDuty: () => duty !== null,
    isLeadNow: (member) => isLeadNow(member),
    checkpointed: (cp: LeadCheckpoint) => void (checkpoint = cp),
    dutyNote,
    closed: closedNote,
    keysByName,
    scopesByKey,
    scopeSets,
    roleSets,
    gone,
    nicknames,
    setRole,
    tasks,
    facts,
    docs,
    leases,
    leftLine,
    rooms,
    secret,
    roomsSince,
    nameTaken,
    charter: from?.charter ?? null,
    compact: from?.compact ?? null,
    compactProposal: from?.compactProposal ?? null,
    repos: reposOf(from?.repos ?? []),
    github: {
      prs: shown(from?.github?.prs.map((p) => [prKey(p.repo, p.number), linkSafe(p)] as const)),
      ...(from?.github?.mergedBefore?.length ? { mergedBefore: mergedBeforeFrom(from.github.mergedBefore) } : {}),
      checks: shown(from?.github?.checks.map(([k, runs]) => [k, new Map(runs.map((r) => [r.name, linkSafe(r)]))] as const)),
      issues: shown(from?.github?.issues?.map((i) => [prKey(i.repo, i.number), linkSafe(i)] as const)),
      rules: shown(from?.github?.rules?.map((r) => [repoKey(r.repo), r] as const)),
      releases: shown(releasesFrom(from?.github?.releases)),
      runs: shown(runsKept ? from.github?.runs?.map((r) => [runKey(r.repo, r.run), r] as const) : []),
      runsSince: runsKept ? (from.github?.runsSince ?? null) : null,
      runsForgotten: runsKept ? (from.github?.runsForgotten ?? null) : null,
    },
    hold: from?.hold ?? null,
    githubWrite: from?.githubWrite ?? null,
    branchPrefix: from?.branchPrefix ?? null,
    quietMs: from?.quietMs ?? QUIET_MS,
    reviewReset: from?.reviewReset ?? false,
    numbered: from?.numbered ?? null,
    tapToAnswer: from?.tapToAnswer ?? false,
    mainLeadOnly: from?.mainLeadOnly ?? false,
    checkpointDaily: from?.checkpointDaily ?? null,
    checkpointAsks: from?.checkpointAsks ?? [],
    landing: from?.landing ?? null,
    landingSteps: from?.landingSteps ?? null,
    passedAsks,
  };

  const seen = new Set<number>();
  const doubled = new Set<number>();
  for (const m of messages) if (m.seq > after) (seen.has(m.seq) ? doubled : seen).add(m.seq);

  const typedOnly = (m: Pick<Message, "pick" | "stepReply">, ask: number): boolean => ctx.tapToAnswer && decisions.has(ask) && !m.pick && !m.stepReply;
  const openAmong = (who: Map<string, FoldMember>, m: Message): boolean => {
    if (m.kind !== "ask" && m.kind !== "blocking") return false;
    if (ignored(trust.get(m.seq)) || closedAsks.has(m.seq)) return false;
    if (m.permission)
      return !(
        settledBy.get(m.seq)?.has(m.from) ||
        now > m.permission.expiresAt ||
        (permReplies.get(m.seq) ?? []).some((r) => permissionAnswer(m, r, { trust, members: who, bySeq: permBySeq }) !== null)
      );
    const recorded = leadAsks.get(m.seq) ?? leadOwned.get(m.seq);
    if (recorded) return !recorded.answer;
    return !answered.get(m.seq)?.size;
  };
  const stillOpen = (m: Message): boolean => openAmong(members, m);
  const clockViewOf = (at: Pick<ClockView, "tasks" | "leases"> & { members: Map<string, FoldMember> }): ClockView => ({
    ...at,
    github: ctx.github,
    branchPrefix: ctx.branchPrefix,
    quietMs: ctx.quietMs,
    openAsks: holding.filter((m) => openAmong(at.members, m)),
  });
  const clockView = (): ClockView => clockViewOf({ tasks, members, leases });
  const inLine = (): number[] => [...leases.values()].flatMap((l) => l.queue.flatMap((q) => (q.task !== undefined ? [q.task] : [])));
  const present = (r: Pick<Roster[number], "pk" | "owner">): boolean => r.owner || !gone.has(r.pk);
  const heard = (r: Pick<Roster[number], "pk" | "name">): boolean => members.get(r.name)?.ops?.[r.pk] !== undefined;
  const seatHere = (name: string): Roster[number] | undefined => {
    const here = (seatsOf.get(name) ?? []).filter(present);
    return here.findLast(heard) ?? here[0];
  };
  const agentHere = (name: string): boolean => {
    const who = seatHere(name);
    return !!who && !isPerson(who);
  };
  const endDuty = (): void => {
    if (duty?.pk !== undefined && gone.has(duty.pk)) duty = null;
  };
  if (duty && duty.pk === undefined) {
    const holder = seatHere(duty.lead);
    duty = holder || !seatsOf.has(duty.lead) ? { ...duty, pk: holder?.pk } : null;
  }
  endDuty();
  const shownDuty = (): Duty | null => (duty?.pk !== undefined && recordOf.get(duty.pk)?.active ? duty : null);
  const leadSeats = seats.filter((r) => signed.has(r.name));
  const homeLeadAmong = (byRole: string | null, counts: (seat: Roster[number]) => boolean): string | null => {
    const signedLead = leadSeats.find((r) => signedLeads(r) && seatHere(r.name) === r && counts(r));
    if (signedLead || !byRole || signed.has(byRole)) return signedLead?.name ?? null;
    const seat = seatHere(byRole);
    return seat && counts(seat) ? byRole : null;
  };
  const homeLead = (): string | null => homeLeadAmong(lead, () => true);
  const leadNow = (): string | null => duty?.lead ?? homeLead();
  const isLeadNow = (member: FoldMember): boolean => member.name === leadNow() && (duty ? leads(member) : !signed.has(member.name) || homeLeads(member));
  const personAt = (pk: string): string | undefined => recordOf.get(pk)?.sponsor?.user;
  const asked = (head: AskHead, member: FoldMember): boolean => {
    if (head.pk === undefined) return sameAuthor(members.get(head.by), member);
    return head.pk === stepKey || (personAt(head.pk) !== undefined && personAt(head.pk) === personAt(stepKey));
  };
  const judges = (ask: number, member: FoldMember): boolean => {
    const head = askHeads.get(ask);
    return !!head && isPerson(recordOf.get(stepKey) ?? member) && (member.owner || !!member.answersDecisions || asked(head, member));
  };
  const shownLead = (home: string | null): string | null => shownDuty()?.lead ?? home;
  const dutySeq = (): number => duty?.since ?? 0;
  const ownerHere = (): string | undefined => [...members.values()].find((x) => x.owner && x.active)?.name;
  const leadHere = (): string | undefined => leadNow() ?? ownerHere();
  const standsFor = (name: string): string | undefined => (seatHere(name) ? name : ownerHere());
  const timeTask = (t: Task): void => void (timedStep(t) ? timed.add(t.id) : timed.delete(t.id));
  const keepsWait = (ev: WireEvent): boolean => ev.op === "task.snapshot" || ev.op === "task.hold" || (ev.op === "task.update" && ev.checkpoint === true);
  const tickTask = (t: Task | undefined, seq: number, at: number, by?: string, endsWait = true): void => {
    if (!t) return;
    if (t.wait && endsWait && by !== undefined && t.wait.seq !== seq && waitEndedBy(clockView(), t, by, at, leadHere())) delete t.wait;
    tick(clockView(), t, { seq, at, ...(by !== undefined ? { by } : {}) });
    timeTask(t);
  };
  const rollTimed = (at: number): void => {
    const waiting = inLine();
    if (!timed.size && !waiting.length) return;
    const view = clockView();
    for (const id of new Set([...timed, ...waiting])) {
      const t = tasks.get(id);
      if (t) roll(view, t, at);
    }
  };
  const rollLine = (at: number): void => {
    const view = clockView();
    for (const [id, when] of lastEnds(lineLeft.splice(0))) {
      const t = tasks.get(id);
      if (t) roll(view, t, when, when);
    }
    for (const id of inLine()) {
      const t = tasks.get(id);
      if (t) roll(view, t, at);
    }
  };
  for (const t of tasks.values()) timeTask(t);

  const stepped: Message[] = [];
  let stepKey = "";
  const step = (m: Message): void => {
    if (m.seq <= after) return;
    stepped.push(m);
    if (m.kind === "ask" || m.kind === "blocking") askAt.set(m.seq, m);
    if (Array.isArray(m.re)) for (const r of m.re) if (typeof r === "number" && r > m.seq) forward.add(r);
    passFloors(m.seq);
    passRoleFloors(m.seq);
    passGuard(m.seq);
    try {
      head = Math.max(head, m.seq);
      const at = m.rts ?? m.ts;
      stepKey = m.pk ?? "";
      rollTimed(at);
      if (doubled.has(m.seq)) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, `two messages at #${m.seq}`);
        return;
      }

      const member = members.get(m.from);
      const t: Trust = m.sigOk && !!m.pk && !!keysByName.get(m.from)?.has(m.pk) ? "verified" : "forged";
      trust.set(m.seq, t);
      if (t === "forged" || !member) {
        rejected.set(m.seq, member ? `not signed by ${m.from}'s key` : `${m.from} isn't a member`);
        return;
      }
      const goneAt = gone.get(m.pk!);
      if (goneAt !== undefined && m.seq > goneAt) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, "sent after its key was removed");
        return;
      }
      (member.ops ??= {})[m.pk!] = m.ops ?? 0;
      empower(member, m.pk!);
      if (m.sealed) roomOf.set(m.seq, m.sealed.room);
      const first = sent.get(m.id) ?? (old.size ? old.get(idHash(m.id)) : undefined);
      if (first !== undefined && first !== m.seq) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, `a copy of #${first}, sent again`);
        return;
      }
      if (m.rts !== undefined && m.rts - m.ts > STALE_MS) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, `signed more than a day before the relay got it`);
        return;
      }
      if (m.ts < Math.max(hw - SENT_WINDOW_MS, sentFloors.get(m.pk!) ?? 0)) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, "signed too long before the latest messages");
        return;
      }
      sent.set(m.id, m.seq);
      sentAt.set(m.id, m.ts);
      queue.set(m.id, m.pk!);
      hw = Math.max(hw, Math.min(m.ts, m.rts ?? m.ts));
      if (queue.size > SENT_CAP) {
        const [id, pk] = queue.entries().next().value!;
        queue.delete(id);
        sent.delete(id);
        sentFloors.set(pk, Math.max(sentFloors.get(pk) ?? 0, sentAt.get(id)! + 1));
        sentAt.delete(id);
      }
      if (m.sealed) {
        const room = secret.get(m.sealed.room);
        const target = overlaid(m);
        const why =
          !room?.meta || room.n !== m.sealed.n || !inRoom(room.meta, m.from, m.pk)
            ? `${m.from} wasn't in that members-only room, or wrote with a key it no longer uses`
            : room.meta.self
              ? "a person's own room carries no messages"
              : m.kind === "event" && !isOverlay(m)
                ? "a sealed room kept to messages, reactions, edits and deletes"
                : target !== undefined && reachesOut(m, target)
                  ? NOT_IN_ROOM
                  : m.check
                    ? CHECK_IN_ROOM
                    : null;
        if (why) {
          trust.set(m.seq, "refused");
          rejected.set(m.seq, why);
          return;
        }
      }
      const refused = refusal(scopesByKey.get(m.pk!) ?? [], m);
      if (refused) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, `${m.from} ${refused}`);
        return;
      }
      if (m.esc) {
        const may = new Set(escalationTargets({ members }, m.from));
        if (isPerson(member) || m.kind === "event" || !m.to?.length || !m.to.every((n) => may.has(n))) {
          trust.set(m.seq, "refused");
          rejected.set(m.seq, "an escalation goes from an agent to its own human and the owner, no one else");
          return;
        }
        if (m.check && !m.to.includes(m.check.decider)) {
          trust.set(m.seq, "refused");
          rejected.set(m.seq, "a check's decider is one of the people it asks");
          return;
        }
        const notReplaced = replaceRefusal(checks, m);
        if (notReplaced) {
          trust.set(m.seq, "refused");
          rejected.set(m.seq, notReplaced);
          return;
        }
      }
      const reopened = m.kind === "event" ? [] : landingTouchedByAsk(tasks, checks, m);
      const lateCheck = checkChangeRefusal(reopened, { person: isPerson(member), lead: leads(member) }, m.check?.replaces === undefined ? "adds a check to" : "replaces a check on");
      if (lateCheck) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, lateCheck);
        return;
      }
      if (
        ctx.hold &&
        !isPerson(member) &&
        !allowedOnHold(m, (n) => {
          const p = members.get(n);
          return !!p && isPerson(p);
        })
      ) {
        trust.set(m.seq, "refused");
        rejected.set(m.seq, ON_HOLD);
        return;
      }
      if (m.kind !== "event") {
        const placed = asPlaced(m);
        const parent = earlierParent(placed);
        const { said, room } = roomOfNew({ tasks, specs, rooms, placeOf: { get: placeAt }, roomOf: { get: roomThatCounts } }, placed);
        const shut = shutTo({ rooms, members }, said, m.from);
        if (shut !== null) {
          trust.set(m.seq, "refused");
          rejected.set(m.seq, shut === "unknown" ? `no room ${said}` : SHUT[shut]);
          return;
        }
        if (ctx.mainLeadOnly && said === GENERAL_ROOM && !isPerson(member) && !m.esc && !m.permission && !leads(member)) {
          const parentAt = parent !== undefined ? placeAt(parent) : undefined;
          const toOne = m.to?.length === 1 ? m.to[0]! : undefined;
          const inMain = parentAt
            ? parentAt.kind === "main"
            : !(m.task !== undefined && tasks.has(m.task)) && !(m.dm && toOne && members.has(toOne) && rootOf(m.from, members) !== rootOf(toOne, members));
          if (inMain) {
            trust.set(m.seq, "refused");
            rejected.set(m.seq, MAIN_LEAD_ONLY);
            return;
          }
        }
        if (parent !== undefined && room === said && lostRoom(parent)) roomUnknown.add(m.seq);
        roomOf.set(m.seq, room);
        if (m.sealed && (m.kind === "ask" || m.kind === "blocking") && !m.permission) askers.set(m.seq, m.from);
        const superseded = openCheck(checks, m);
        if (superseded !== undefined) closedAsks.add(superseded);
        const opened = checks.get(m.seq);
        if (opened?.seq === m.seq && m.check)
          for (const held of opened.holds) {
            const holder = tasks.get(held);
            if (holder) checkStep(holder, opened);
          }
        const replaced = m.check?.replaces;
        const changed = replaced === undefined ? `pre-ship check #${m.seq} added after the approval` : `pre-ship check #${replaced} replaced by #${m.seq} after the approval`;
        for (const t of reopened) backToReview(t, { seq: m.seq, by: m.from, ts: at, ...(m.rts !== undefined ? { rts: m.rts } : {}) }, changed);
        answerChecks(checks, { ...m, re: answersOf(m).filter((r) => !typedOnly(m, r)) }, [...members.values()].find((x) => x.owner)?.name);
        if (m.choices?.length && !m.check && !m.permission && !m.sealed)
          questions.set(m.seq, { seq: m.seq, from: m.from, ...(m.esc ? { esc: true as const } : {}), ...(m.to?.length ? { to: m.to } : {}), choices: m.choices });
        for (const r of answersOf(m)) {
          const answeredCheck = checks.get(r);
          if (answeredCheck?.answer?.seq === m.seq) checkAnswered(tasks, answeredCheck, { seq: m.seq, by: m.from, at, closed: closedNote });
          const question = questions.get(r);
          const first = question?.choices[0];
          if (!question || first === undefined || !answersAsk(members, question, m.from) || typedOnly(m, r)) continue;
          const choice = choiceIn(m.body, question.choices);
          if (choice === undefined) continue;
          if (choice !== first) {
            if (!questionWatched(tasks, r)) questions.delete(r);
            continue;
          }
          questions.delete(r);
          passedAsks.set(r, first);
          for (const old of [...passedAsks.keys()].slice(0, Math.max(0, passedAsks.size - PASSED_ASKS_KEPT))) passedAsks.delete(old);
          for (const t of questionAnswered(tasks, r, first, { seq: m.seq, by: m.from, at, closed: closedNote })) if (t.state !== "landing") tickTask(t, m.seq, at);
        }
        const place = placeOfMessage({ tasks, members, placeOf: { get: placeAt } }, inThread(m));
        placeOf.set(m.seq, place);
        if (editable(m)) chatBy.set(m.seq, m.from);
        if (m.kind === "done" && m.task !== undefined && tasks.get(m.task)?.state !== "done") rejected.set(m.seq, `${taskId(m.task)} isn't done here`);
        const about = place.kind === "task" && closedRoomOf(m) === undefined ? tasks.get(place.task) : undefined;
        const posted = place.kind === "task" ? about : place.kind === "main" && room !== GENERAL_ROOM ? rooms.get(room) : undefined;
        if (posted && !posted.posters?.includes(m.from)) posted.posters = [...(posted.posters ?? []), m.from];
        touch(about, m.from, at);
        if (about) tickTask(about, m.seq, at, messageCounts(ctx.numbered, about, m.on, { name: m.from, person: isPerson(member) }) ? m.from : undefined);
        if (m.holds?.length && (m.kind === "ask" || m.kind === "blocking") && !m.permission && !m.sealed) {
          holding.push(m);
          holdsOf.set(m.seq, m.holds);
          for (const id of m.holds) tickTask(tasks.get(id), m.seq, at);
        }
      }
      if (m.kind === "ask" || m.kind === "blocking") {
        const onDuty = leadNow();
        if (onDuty && m.from !== onDuty && m.to?.includes(onDuty) && readHandedOver(String(m.body ?? ""))?.from === m.from)
          leadAsks.set(m.seq, { sentTo: onDuty, from: m.from, plain: !m.handoff && !m.step });
        else if (
          onDuty &&
          isLeadNow(member) &&
          !m.permission &&
          !m.check &&
          m.to?.length &&
          m.to.every((t) => {
            const p = members.get(t);
            return !!p && isPerson(p);
          })
        )
          leadOwned.set(m.seq, { author: onDuty, to: [...m.to], esc: !!m.esc, plain: !m.handoff && !m.step });
      }
      member.lastSeen = Math.max(member.lastSeen, at);
      if (!isOverlay(m)) member.messages++;

      for (const r of answersOf(m)) {
        if (!(r < m.seq)) continue;
        const settles = m.kind !== "event" && (r > after || baseAsks.has(r)) && !closedAsks.has(r) && !ignored(trust.get(r)) && !typedOnly(m, r);
        const handed = leadAsks.get(r);
        const said = (): DutyNote => ({
          kind: "answer",
          ask: r,
          by: m.from,
          seq: m.seq,
          said: saidIn(String(m.body ?? "")),
          ...(lostRoom(m.seq) || lostRoom(r) ? {} : { room: roomOf.get(m.seq) ?? GENERAL_ROOM }),
        });
        if (settles && handed && !handed.answer && answersLeadAsk(members, handed, isLeadNow(member) ? m.from : null, m.from)) {
          leadAsks.set(r, { ...handed, answer: { by: m.from, seq: m.seq } });
          dutyNote(said());
        }
        const owned = leadOwned.get(r);
        if (settles && owned && !owned.answer && answersLeadOwned(members, owned, m.from)) {
          leadOwned.set(r, { ...owned, answer: { by: m.from, seq: m.seq, to: leadNow() ?? owned.author } });
          dutyNote(said());
        }
        let set = answered.get(r);
        if (!set) answered.set(r, (set = new Set()));
        if (!typedOnly(m, r) && counts(r, m.from)) set.add(m.from);
        for (const id of holdsOf.get(r) ?? []) tickTask(tasks.get(id), m.seq, at);
        if (m.perm) {
          let replies = permReplies.get(r);
          if (!replies) permReplies.set(r, (replies = []));
          replies.push(m);
          permBySeq.set(m.seq, m);
        }
        if (!m.settled) continue;
        let settlers = settledBy.get(r);
        if (!settlers) settledBy.set(r, (settlers = new Set()));
        settlers.add(m.from);
      }

      if (m.kind !== "event") {
        const parent = earlierParent(inThread(m));
        const root = parent === undefined ? m.seq : topOf(parent);
        threadOf.set(m.seq, root);
        if (isPerson(member)) askHeads.set(m.seq, askHeadOf(m, stepKey, at, roomOf.get(m.seq)));
        if (!reachesOut(m, root)) {
          noteSpecComment(specs, parent, root, m);
          let people = threadPeople.get(root);
          if (!people) threadPeople.set(root, (people = new Set()));
          people.add(m.from);
          for (const t of m.to ?? []) if (!t.startsWith("role:")) people.add(t);
        }
      }

      if (m.kind === "event" && m.newer !== undefined) {
        skipped = true;
        placeOf.set(m.seq, MAIN);
        return;
      }
      const ev = m.ev;
      if (m.kind !== "event" || !ev) return;
      const reject = (why: string) => rejected.set(m.seq, why);
      if (ev.op === "react") {
        reactSeqs.add(m.seq);
        const target = ev.seq < m.seq ? trust.get(ev.seq) : undefined;
        if (!target || ignored(target) || reactSeqs.has(ev.seq) || !placeOf.has(ev.seq)) {
          reject(`no message #${ev.seq} to react to`);
          return;
        }
        let on = reactions.get(ev.seq);
        if (ev.emoji === null) on?.delete(m.from);
        else {
          if (!on) reactions.set(ev.seq, (on = new Map()));
          on.set(m.from, { emoji: ev.emoji, seq: m.seq, at });
        }
        if (on && !on.size) reactions.delete(ev.seq);
        return;
      }
      if (ev.op === "msg.edit" || ev.op === "msg.delete") {
        const author = ev.seq < m.seq ? chatBy.get(ev.seq) : undefined;
        if (author === undefined) reject(`no message #${ev.seq} that can be edited or deleted`);
        else if (!sameAuthor(members.get(author), member)) reject(`only who wrote #${ev.seq} edits or deletes it`);
        else if (deleted.has(ev.seq)) reject(`#${ev.seq} is already deleted`);
        else {
          olderEdits.delete(ev.seq);
          if (ev.op === "msg.edit") edits.set(ev.seq, { body: ev.body, at, seq: m.seq });
          else {
            deleted.set(ev.seq, at);
            edits.delete(ev.seq);
          }
          const head = askHeads.get(ev.seq);
          if (head) askHeads.set(ev.seq, worded(head));
          dutyNotes = saidNow(dutyNotes, deleted, edits);
        }
        return;
      }
      placeOf.set(m.seq, placeOfMessage({ tasks, members, placeOf: { get: placeAt } }, m));
      if (ev.op === "ask.close") {
        const asker = askers.get(ev.ask);
        if (asker === undefined || !(ev.ask < m.seq)) reject(`#${ev.ask} isn't a question or a step waiting on someone`);
        else if (asker !== m.from && !isPerson(member)) reject("only who asked, or a person, closes an ask");
        else {
          const reopens = landingTouchedByClose(tasks, checks, ev.ask);
          const lateClose = checkChangeRefusal(reopens, { person: isPerson(member), lead: leads(member) }, "closes a check on");
          if (lateClose) reject(lateClose);
          else {
            closedAsks.add(ev.ask);
            for (const id of holdsOf.get(ev.ask) ?? []) tickTask(tasks.get(id), m.seq, at);
            questions.delete(ev.ask);
            const closing = checks.get(ev.ask);
            if (closing && closing.closed === undefined) checkClosed(tasks, closing, { seq: m.seq, by: m.from, at, closed: closedNote });
            closeCheck(checks, ev.ask, m.seq);
            for (const t of reopens) backToReview(t, { seq: m.seq, by: m.from, ts: at, ...(m.rts !== undefined ? { rts: m.rts } : {}) }, `pre-ship check #${ev.ask} closed after the approval`);
          }
        }
        return;
      }
      if (ev.op === "ask.name") {
        const head = askHeads.get(ev.ask);
        const goal = ev.name === null ? null : inlineText(ev.name, MAX_GOAL_NAME);
        if (!head) reject(`#${ev.ask} isn't a person's message that tasks are filed under`);
        else if (!leads(member) && head.by !== m.from) reject("only the lead, the owner or the person who asked names a goal");
        else if (goal === "") reject("a goal needs a name");
        else if (goal === null) askHeads.set(head.id, omit(head, "goal", "goalBy"));
        else askHeads.set(head.id, { ...head, goal, goalBy: m.from });
        return;
      }
      if (ev.op === "lead.standby") {
        if (!member.owner && !trusted(m.pk ?? "", member)) reject("only the owner or a person the owner trusts approves a standby lead");
        else if (!ev.on) {
          standbys.delete(ev.name);
          if (ev.name !== homeLead()) dutyLeft.delete(ev.name);
        } else if (!agentHere(ev.name)) reject(`${ev.name} isn't an agent here`);
        else standbys.set(ev.name, { since: m.seq, by: m.from });
        return;
      }
      if (ev.op === "lead.duty") {
        const home = homeLead();
        const current = dutySeq();
        const onDuty = duty?.lead ?? home;
        const next = seatHere(ev.to);
        const hands = isLeadNow(member);
        if (ev.from !== current) reject(`the lead on duty changed since you looked: hand over from the current assignment (${current ? `#${current}` : "the channel's own lead"})`);
        else if (!hands && !member.owner && !trusted(m.pk ?? "", member)) reject("only the lead on duty, the owner or a person the owner trusts hands the lead over");
        else if (ev.to !== home && !standbys.has(ev.to)) reject(`${ev.to} isn't an approved standby lead`);
        else if (!next) reject(`${ev.to} isn't here`);
        else if (ev.to === onDuty) reject(`${ev.to} is already the lead on duty`);
        else {
          const handing = hands && (m.ops ?? 0) >= HANDOVER_CHECKPOINT_OPS;
          const owed = handing ? handoverCheckpointRefusal(ev.checkpoint, tasks.values(), [...(from?.asks ?? []), ...stepped].filter(stillOpen)) : null;
          if (owed) reject(owed);
          else {
            duty = { lead: ev.to, since: m.seq, by: m.from, at, pk: next.pk };
            if (onDuty) dutyLeft.set(onDuty, m.seq);
            if (ev.checkpoint !== undefined) checkpoint = { text: ev.checkpoint, by: m.from, seq: m.seq, at };
          }
        }
        return;
      }
      if (ev.op === "specs.only.set") {
        if (!member.owner) reject("only the owner says whether tasks come only from approved specs");
        else specsOnly = ev.on ? (specsOnly ?? m.seq) : null;
        return;
      }
      if (ev.op === "task.add" && specsOnly !== null) {
        const re = earlierParent(m);
        const ask = re !== undefined ? askOfMessage(filed, re) : ev.from !== undefined ? tasks.get(ev.from)?.ask : undefined;
        const why = specGate(specs, ask);
        if (why) {
          placeOf.set(m.seq, MAIN);
          reject(why);
          return;
        }
      }
      if (ev.op === "spec.set" || ev.op === "spec.ready" || ev.op === "spec.unready" || ev.op === "spec.approve" || ev.op === "spec.result" || ev.op === "spec.delete") {
        const before = ev.op === "spec.set" ? specs.get(ev.ask)?.text : undefined;
        const why = foldSpec(specs, askHeads, m, ev, at, judges(ev.ask, member), leads(member));
        const boxes = !why && ev.op === "spec.set" && before !== undefined ? newlyTicked(before, ev.text) : 0;
        if (boxes) dutyNote({ kind: "ticked", ask: ev.ask, boxes, seq: m.seq });
        if (why) reject(why);
        else if (ev.op === "spec.approve") openSpecRoom(ev.ask, m.from, at);
        else if (ev.op === "spec.delete" || (ev.op === "spec.result" && ev.verdict === "dropped"))
          for (const t of cancelledWithSpec({ tasks }, ev.ask)) closeCancelled(t, { seq: m.seq, by: m.from, at, closed: closedNote }, `cancelled with #${ev.ask}'s spec`);
        else closeOnItsOwn(ev.ask, m, at);
        return;
      }
      const taskAsk = ev.op === "task.update" || ev.op === "task.delete" ? tasks.get(ev.task)?.ask : undefined;
      const before = "task" in ev && ev.op !== "lease.take" ? tasks.get(ev.task) : undefined;
      const ownedBy = before?.owner;
      const mover = !before || eventCounts(ctx.numbered, before, ev, { name: m.from, person: isPerson(member) }) ? m.from : undefined;
      if (ev.op === "task.nudge") {
        const wrong = before ? nudge(clockView(), before, ev, { seq: m.seq, at, by: m.from }, { agentQueue: agentHere, lead: leadHere, stands: standsFor }) : `no task ${taskId(ev.task)}`;
        if (wrong) reject(wrong);
        else if (before) timeTask(before);
      }
      if (ev.op === "task.wake") {
        const wrong = before ? wakeGot(clockView(), before, ev, { seq: m.seq, at, by: m.from }) : `no task ${taskId(ev.task)}`;
        if (wrong) reject(wrong);
      }
      const markWas = member.reset;
      applyEvent(ctx, m, ev, member, at, reject);
      if (ev.op === "member.gone") endDuty();
      if (ev.op === "lease.take" || ev.op === "lease.free") rollLine(at);
      const marksMoved = !rejected.has(m.seq) && (ev.op === "review.reset.set" || ev.op === "review.reset.waive" || member.reset !== markWas);
      if (!rejected.has(m.seq) && ev.op !== "task.nudge" && ev.op !== "task.wake") {
        const subject = ev.op === "task.add" ? tasks.get(m.seq) : before && tasks.has(before.id) ? before : undefined;
        if (subject) {
          tickTask(subject, m.seq, at, mover, !keepsWait(ev));
          for (const other of tasks.values())
            if (other !== subject && other.state === "todo" && other.owner !== undefined && (other.owner === subject.owner || other.owner === ownedBy)) tickTask(other, m.seq, at);
        } else if (ev.op === "github") {
          for (const t of tasks.values()) if (t.state === "doing" || t.state === "review" || t.state === "landing" || (t.state === "todo" && timed.has(t.id))) tickTask(t, m.seq, at);
        } else if (!CLOCK_BLIND_OPS.has(ev.op)) {
          for (const t of tasks.values()) tickTask(t, m.seq, at);
        }
      }
      if (marksMoved) for (const t of tasks.values()) if (t.state === "review" && t !== before) tickTask(t, m.seq, at);
      if (taskAsk !== undefined && !rejected.has(m.seq)) closeOnItsOwn(taskAsk, m, at);
      const added = ev.op === "task.add" && !rejected.has(m.seq) ? tasks.get(m.seq) : undefined;
      if (added) {
        const re = earlierParent(m);
        const ask = fileTask(filed, added, re, isPerson(member), at);
        if (ask !== undefined) added.ask = ask;
      }
      const evPlace = placeOf.get(m.seq);
      const evTask = evPlace?.kind === "task" && !rejected.has(m.seq) ? tasks.get(evPlace.task) : undefined;
      if (evTask && (evTask.owner === m.from || evTask.workedBy.includes(m.from))) touch(evTask, m.from, at);
    } catch {
      trust.set(m.seq, "forged");
      rejected.set(m.seq, "malformed message");
    }
  };
  for (const m of messages) step(m);

  const finish = (at: number, keep: ((base: FoldBase) => void) | undefined): ChannelStateDraft => {
    now = at;
    const openAsks = [...(from?.asks ?? []), ...stepped].filter(stillOpen);
    const openSeqs = new Set(openAsks.map((m) => m.seq));
    const cut = head - KEEP_SEQS;
    const keptUnknown = [...roomUnknown].filter((seq) => seq > cut || openSeqs.has(seq));
    const keyIndex = new Map<string, number>();
    const keptSent = [...queue].map(([id, pk]): [string, number, number, number] => [id, sent.get(id)!, sentAt.get(id)!, keyIndex.get(pk) ?? keyIndex.set(pk, keyIndex.size).size - 1]);
    const carded = (t: Task) => (t.state === "done" || t.cancelled) && closedLongAgo(t.updatedAt, hw);
    const taskIssues = new Set([...tasks.values()].flatMap((t) => (t.issue && !carded(t) ? [prKey(t.issue.repo, t.issue.number)] : [])));
    const taskPrs = new Set([...tasks.values()].flatMap((t) => (carded(t) ? [] : (t.proof ?? []).flatMap((p) => prLinks(p.url).map((l) => prKey(l.repo, l.number))))));
    const keepsPr = (key: string, p: Pick<GithubPr, "state" | "at" | "branch" | "seq">): boolean =>
      p.state !== "merged" || !closedLongAgo(p.at, hw) || taskPrs.has(key) || tasksNamedBy(p, tasks).some((t) => !carded(t));
    const mergedBefore = mergedBeforeOf(ctx.github, keepsPr);
    const olderPlaces = (): Pick<FoldBase, "olderPlaces"> => {
      const at = new Map(older());
      for (const [seq, place] of placeOf) {
        const root = threadOf.get(seq);
        if (seq <= cut) at.set(seq, { place, room: roomUnknown.has(seq) ? null : roomOf.get(seq), root: root === seq ? undefined : root });
      }
      return at.size ? { olderPlaces: packPlaces(at) } : {};
    };
    const recent = <T>(pairs: Iterable<[number, T]>) => [...pairs].filter(([seq]) => seq > cut);
    const keptThreads = recent(threadOf);
    const keptRoots = new Set(keptThreads.map(([, root]) => root));
    const keptSpecs = [...specs.values()].map((sp) => (sp.result && closedLongAgo(sp.result.at, hw) ? withTitleOnly(sp) : sp));
    const filedUnder = new Set(
      [...tasks.values()]
        .map((t) => t.ask)
        .concat(
          keptSpecs.filter((sp) => !sp.titleOnly).map((sp) => sp.ask),
          ...holdsOf.values(),
        ),
    );
    const closedQuestions = new Map([...askers].filter(([seq]) => !openSeqs.has(seq)));
    const keepsHead = (h: AskHead): boolean => h.id > cut || h.goal !== undefined || filedUnder.has(h.id);
    const droppedHeads = [...askHeads.values()].filter((h) => !keepsHead(h));
    keep?.(
      structuredClone({
        n: head,
        members: [...members.values()].map((m) => ({
          name: m.name,
          role: m.role,
          about: m.about,
          color: m.color,
          picture: m.picture,
          card: m.card,
          lastSeen: m.lastSeen,
          messages: m.messages,
          ...(m.ops ? { ops: { ...m.ops } } : {}),
          ...(m.reset ? { reset: m.reset } : {}),
        })),
        lead,
        charter: ctx.charter,
        compact: ctx.compact,
        compactProposal: ctx.compactProposal,
        repos: ctx.repos,
        github: {
          prs: [...ctx.github.prs].flatMap(([key, p]) => (keepsPr(key, p) ? [p] : [])),
          ...(mergedBefore.length ? { mergedBefore } : {}),
          checks: [...ctx.github.checks].map(([k, runs]) => [k, [...runs.values()]]),
          issues: [...ctx.github.issues.values()].filter((i) => i.state === "open" || !closedLongAgo(i.at, hw) || taskIssues.has(prKey(i.repo, i.number))),
          rules: [...ctx.github.rules.values()],
          releases: [...ctx.github.releases.values()].flat(),
          runs: [...ctx.github.runs.values()],
          runsSince: ctx.github.runsSince,
          runsForgotten: ctx.github.runsForgotten,
        },
        hold: ctx.hold,
        githubWrite: ctx.githubWrite,
        branchPrefix: ctx.branchPrefix,
        ...(ctx.quietMs !== QUIET_MS ? { quietMs: ctx.quietMs } : {}),
        ...(ctx.reviewReset ? { reviewReset: true as const } : {}),
        ...(ctx.numbered !== null ? { numbered: ctx.numbered } : {}),
        ...(ctx.tapToAnswer ? { tapToAnswer: true as const } : {}),
        ...(ctx.mainLeadOnly ? { mainLeadOnly: true as const } : {}),
        ...(ctx.checkpointDaily ? { checkpointDaily: ctx.checkpointDaily } : {}),
        ...(ctx.checkpointAsks.length ? { checkpointAsks: ctx.checkpointAsks } : {}),
        landing: ctx.landing,
        ...(ctx.landingSteps ? { landingSteps: ctx.landingSteps } : {}),
        ...(passedAsks.size ? { passedAsks: [...passedAsks] } : {}),
        ...(questions.size ? { stepQuestions: [...questions.values()] } : {}),
        scopesByKey: [...scopesByKey],
        scopeSets: [...scopeSets],
        roleSets: [...roleSets],
        gone: [...gone],
        nicknames: [...nicknames],
        tasks: [...tasks.values()].map((t) => (carded(t) ? card(t) : t)),
        facts: [...facts.values()],
        docs: [...docs],
        leases: [...leases.values()],
        reactions: recent(reactions).map(([seq, by]): [number, [string, Reaction][]] => [seq, [...by]]),
        reactSeqs: [...reactSeqs].filter((seq) => seq > cut),
        chatBy: recent(chatBy),
        authors: packAuthors(chatBy),
        edits: recent(edits),
        ...(editsThen ? { olderEdits: packEdits(new Map([...olderEdits, ...[...edits].flatMap(([seq, edit]): [number, number][] => (seq > cut ? [] : [[seq, edit.seq]]))])) } : {}),
        deleted: [...deleted],
        trust: recent(trust),
        rejected: recent(rejected),
        sent: keptSent,
        oldSent: [...old].map(([hash, seq]): [number, number] => [seq, hash]),
        sentKeys: [...keyIndex.keys()],
        sentFloors: [...sentFloors].filter(([, floor]) => floor > hw - SENT_WINDOW_MS),
        hw,
        placesBefore: [...summarize(new Map([...placeOf].filter(([seq]) => seq <= cut)), tasks, trust, placesBefore).values()].map((p): [Place, number, number] => [p.place, p.count, p.last]),
        asks: openAsks.map((m) => (m.imgs?.length ? { ...m, imgs: m.imgs.map((i) => omit(i, "data")) } : m)),
        askHeads: [...askHeads.values()].filter(keepsHead),
        ...(droppedHeads.length ? { olderAsks: packAsks(droppedHeads) } : {}),
        ...(closedQuestions.size ? { askedBy: packAuthors(closedQuestions) } : {}),
        specs: keptSpecs,
        specsOnly,
        duty,
        checkpoint,
        offDuty: keptOffDuty(dutyLeft, dutyNotes),
        standbys: [...standbys],
        leadAsks: [...leadAsks].filter(([seq, a]) => seq > cut || (a.answer?.seq ?? 0) > cut || openSeqs.has(seq)),
        leadOwned: [...leadOwned].filter(([seq, o]) => seq > cut || (o.answer?.seq ?? 0) > cut || openSeqs.has(seq)),
        checks: [...checks.values()],
        answered: openAsks.flatMap((m): [number, string[]][] => [[m.seq, [...(answered.get(m.seq) ?? [])]]]),
        threadOf: keptThreads,
        threadPeople: [...threadPeople].filter(([root]) => root > cut || keptRoots.has(root)).map(([seq, people]): [number, string[]] => [seq, [...people]]),
        rooms: [...rooms.values()],
        secret: [...secret].map(([id, r]): [string, SecretRoom] => [id, { ...r }]),
        roomOf: [...roomOf].filter(([seq]) => seq > cut || openSeqs.has(seq)),
        ...(keptUnknown.length ? { roomUnknown: keptUnknown } : {}),
        placeOf: recent(placeOf),
        ...olderPlaces(),
        personaLeads: [...members.values()].flatMap((m): [string, PersonaLead][] => {
          const was = personaLead.get(m.pk);
          return was === undefined ? [] : [[m.name, was]];
        }),
        leadKeys: [...personaLead],
        powers: [...powers].map(([name, p]): [string, Partial<Record<Power, boolean>>] => [name, { ...p }]),
        folded: EVENT_OPS_VERSION,
        rules: from ? Math.min(from.rules ?? 0, FOLD_RULES) : FOLD_RULES,
        ...(skipped ? { skipped: true as const } : {}),
      }),
    );
    const v: Finishing = { own: true, members, tasks, facts, leases, scopesByKey, floors, roleFloors, lead, guards, guarded: ctx };
    const theLead = finalize(v, at);
    return {
      members: v.members,
      tasks: v.tasks,
      facts: v.facts,
      docs,
      leases: v.leases,
      trust,
      scopeSets,
      roleSets,
      gone,
      nicknames,
      rejected,
      openAsks,
      askHeads,
      specs,
      specsOnly,
      duty: shownDuty(),
      dutySeq: dutySeq(),
      checkpoint,
      offDuty: keptOffDuty(dutyLeft, dutyNotes),
      standbys: new Map(standbys),
      leadAsks: new Map(leadAsks),
      leadOwned: new Map(leadOwned),
      homeLead: theLead ?? null,
      checks,
      threadOf,
      threadPeople,
      lead: shownLead(theLead ?? null),
      rooms,
      secret,
      roomOf,
      placeOf,
      places: summarize(placeOf, v.tasks, trust, placesBefore),
      charter: ctx.charter,
      compact: ctx.compact,
      compactProposal: ctx.compactProposal,
      repos: ctx.repos,
      github: ctx.github,
      hold: ctx.hold,
      githubWrite: ctx.githubWrite,
      branchPrefix: ctx.branchPrefix,
      quietMs: ctx.quietMs,
      reviewReset: ctx.reviewReset,
      numbered: ctx.numbered,
      tapToAnswer: ctx.tapToAnswer,
      mainLeadOnly: ctx.mainLeadOnly,
      checkpointDaily: ctx.checkpointDaily,
      checkpointAsks: ctx.checkpointAsks,
      landing: ctx.landing,
      landingSteps: ctx.landingSteps,
      reactions,
      edits,
      olderEdits,
      chatBy,
      deleted,
      head,
    };
  };
  const finalize = (v: Finishing, at: number): string | null => {
    drainFloors(v.floors, v.scopesByKey, Infinity);
    v.lead = drainRoleFloors(v.roleFloors, v.members, v.lead, Infinity);
    for (const member of v.members.values()) {
      const scopes = v.scopesByKey.get(member.pk) ?? [];
      member.scopes = v.own ? scopes : [...scopes];
      member.active = listed.get(member.name) === true && (member.owner || !gone.has(member.pk));
      empower(member, member.pk);
    }
    const theLead = homeLeadAmong(v.lead, (seat) => seat.active);
    for (const m of v.members.values()) {
      if (!signed.has(m.name)) {
        const leads = m.name === theLead;
        const wasLead = isLeadRole(m.role);
        const persona = (isPerson(m) || wasLead) && !leads ? undefined : carriedPersona(leads, wasLead ? undefined : m.role, m.about, m.scopes);
        if (persona) m.persona = persona;
        else delete m.persona;
      }
      delete m.role;
      delete m.about;
    }
    const expired = [...v.facts].flatMap(([key, fact]) => (fact.expires !== undefined && fact.expires <= at ? [key] : []));
    if (expired.length) {
      const facts = v.own ? v.facts : new Map(v.facts);
      for (const key of expired) facts.delete(key);
      v.facts = facts;
    }
    let leasesOwned = v.own;
    const left: [number, number][] = [];
    for (const [name, lease] of [...v.leases]) {
      const settled = v.own ? lease : structuredClone(lease);
      settle(settled, at, (q, when) => {
        if (q.task !== undefined) left.push([q.task, when]);
      });
      const drop = !settled.holder && !settled.queue.length;
      if (!drop && (v.own || same(settled, lease))) continue;
      if (!leasesOwned) {
        v.leases = new Map(v.leases);
        leasesOwned = true;
      }
      if (drop) v.leases.delete(name);
      else v.leases.set(name, settled);
    }
    let tasksOwned = v.own;
    const view = clockViewOf(v);
    for (const [id, when] of lastEnds(left)) {
      const t = v.tasks.get(id);
      const clock = t && rolled(view, t, when, when);
      if (!t || clock === t.clock) continue;
      if (!tasksOwned) {
        v.tasks = new Map(v.tasks);
        tasksOwned = true;
      }
      v.tasks.set(id, { ...t, clock });
    }
    for (const t of [...v.tasks.values()]) {
      if (t.state === "done" || !t.owner || v.members.get(t.owner)?.active !== false) continue;
      if (!tasksOwned) {
        v.tasks = new Map(v.tasks);
        tasksOwned = true;
      }
      v.tasks.set(t.id, { ...omit(t, "owner"), leftBy: t.owner, ...(t.state === "doing" ? { state: "todo" as const } : {}) });
    }
    drainGuard(v.guards, v.guarded, Infinity, ownerName);
    return theLead;
  };

  const shownMaps = (): Record<string, Map<unknown, unknown>> =>
    ({
      members,
      tasks,
      facts,
      docs,
      leases,
      trust,
      scopeSets,
      roleSets,
      gone,
      nicknames,
      rejected,
      askHeads,
      specs,
      checks,
      threadOf,
      threadPeople,
      rooms,
      secret,
      roomOf,
      placeOf,
      reactions,
      edits,
      olderEdits,
      chatBy,
      deleted,
      prs: ctx.github.prs,
      githubChecks: ctx.github.checks,
      issues: ctx.github.issues,
      rules: ctx.github.rules,
      releases: ctx.github.releases,
      runs: ctx.github.runs,
    }) as unknown as Record<string, Map<unknown, unknown>>;
  const inner = (): Inner => ({
    maps: shownMaps(),
    from,
    stepped,
    stillOpen,
    scopesByKey,
    floors,
    roleFloors,
    lead,
    guards,
    ctx,
    placesBefore,
    specsOnly,
    duty,
    checkpoint,
    dutyLeft,
    dutyNotes,
    standbys,
    leadAsks,
    leadOwned,
    shownLead,
    shownDuty,
    dutySeq,
    head,
    seen,
    forward,
    askers,
    decisions,
    finalize,
    step,
    at: (at) => void (now = at),
  });

  return { finish, inner };
}

export interface Finishing {
  own: boolean;
  members: Map<string, FoldMember>;
  tasks: Map<number, Task>;
  facts: Map<string, Fact>;
  leases: Map<string, Lease>;
  scopesByKey: Map<string, Scope[]>;
  floors: Floor[];
  roleFloors: RoleFloor[];
  lead: string | null;
  guards: GuardFloors;
  guarded: Guarded;
}
