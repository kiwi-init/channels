import type { Frozen } from "@kiwi/core/state.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { GENERAL_ROOM, ignored, isQuiet, ROBOT_FACES, type ChannelIcon, type Color, type Message } from "@kiwi/core/protocol.ts";
import { isPerson, personOf, rootOf, sentTo, type Seat } from "@kiwi/core/room-rules.ts";
import { answersAsk, answersDecisions, decidersOf, dmPlace, MAIN, openRound, placeFromKey, placeKey, taskId, type ChannelState } from "@kiwi/core/state.ts";
import { messageSentTo, roomOfMessage } from "@kiwi/core/state/rooms.ts";
import type { FoldMember, Place, Room } from "@kiwi/core/state/types.ts";

import { askLabel, asksFor, chosenOf, heldAsks } from "@kiwi/app/asks.ts";
import { agentColors, avatarIndex } from "@kiwi/app/avatar-pick.ts";
import { chipsFor } from "@kiwi/app/reactions.ts";
import type { Online } from "@kiwi/channel/online.ts";
import { aimAt, besideTheirRoom, dmRoomFor, dmRoomWith } from "@kiwi/app/dm.ts";
import { knownHarness, monoHarness } from "@kiwi/app/harness.ts";
import { named, namedMarkdown } from "@kiwi/app/mentions.ts";
import { lastPreview } from "@kiwi/app/preview.ts";
import { preview } from "../../ui/src/chat/preview.ts";
import { reviewsFor } from "@kiwi/channel/task-actions.ts";
import { shownOf } from "./decide.ts";
import { hiddenBy, standBoard, standsIn, standView, type StandScope } from "./stand.ts";
import { asShown, DELETION } from "./words.ts";
import type { AskView, ChangeView, Connection, IconView, MemberView, MessageView, NeedView, PlaceView, ReviewView, RoomView, TaskView } from "./wire.ts";

const SHOWN = 300;
const QUOTE_CHARS = 140;

export interface RoomInput {
  code: string;
  title: string;
  icon: ChannelIcon | null;
  me: string;
  isOwner: boolean;
  connection: Connection;
  gone: "removed" | "closed" | null;
  error: string | null;
  head: number;
  first: number;
  messages: readonly Message[];
  state: ChannelState;
  online: ReadonlyMap<string, Online>;
  place: string;
  late?: ReadonlySet<number>;
  needs?: NeedView[];
  told?: ReadonlyMap<number, number>;
}

const iconView = (icon: ChannelIcon | null, title: string): IconView => icon ?? { kind: "robot", robot: ROBOT_FACES[avatarIndex(title.trim().toLowerCase(), ROBOT_FACES.length)]! };

const oneLine = (s: string, max: number): string => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function memberView(m: FoldMember, state: ChannelState, online: ReadonlyMap<string, Online>, worn: ReadonlyMap<string, Color>): MemberView {
  const here = online.get(m.name);
  const activity = here?.activity;
  const harness = knownHarness(m.runs?.harness ?? m.card?.harness);
  const kind = m.kind ?? (m.owner ? "human" : "agent");
  return {
    name: m.name,
    display: m.display ?? m.name,
    kind,
    role: m.role ?? null,
    face: kind === "human" ? null : state.lead === m.name ? "lead" : (m.persona?.role ?? null),
    owner: m.owner,
    lead: state.lead === m.name,
    color: m.color ?? worn.get(m.name) ?? null,
    here: !!here,
    activity: activity && activity.state !== "unknown" ? { state: activity.state, tool: activity.tool ?? null, since: activity.since ?? null } : null,
    sponsor: m.sponsor?.name ?? null,
    model: m.runs?.model ?? null,
    harness,
    mono: harness !== null && monoHarness(harness),
    doing: [...state.tasks.values()].filter((t) => t.owner === m.name && t.state === "doing").map((t) => t.id),
    person: personOf(m, [...state.members.values()]),
    picture: pictureOf(m, state),
  };
}

function pictureOf(m: FoldMember, state: ChannelState): string | null {
  if (!isPerson(m)) return null;
  if (m.picture) return m.picture.data;
  const seats = [...state.members.values()];
  const who = personOf(m, seats);
  if (!who.startsWith("person:")) return null;
  return seats.find((s) => s.active && isPerson(s) && s.picture && personOf(s, seats) === who)?.picture?.data ?? null;
}

const roomIdOf = (code: string): string | null => {
  try {
    return decodeJoinCode(code).roomId;
  } catch {
    // A code that doesn't decode leaves the room without an id; it then gets no Live Activity.
    return null;
  }
};

const ROOM_KEY = /^room:(.+)$/;

export const isRoomKey = (key: string): boolean => ROOM_KEY.test(key);

const roomKey = (id: string): string => `room:${id}`;

interface Seen {
  rooms: ReadonlyMap<string, Room>;
  members: ReadonlyMap<string, Seat>;
}

export function roomsFor(state: Frozen<Seen>, me: string): Frozen<Room[]> {
  return [...state.rooms.values()].filter((r) => r.id !== GENERAL_ROOM && !r.dm && !r.self && sentTo(r, me, state.members));
}

export const roomKeysFor = (state: Frozen<Seen>, me: string): string[] => roomsFor(state, me).map((r) => roomKey(r.id));

export function personKeysFor(state: Pick<ChannelState, "members">, me: string): string[] {
  const root = rootOf(me, state.members);
  return [...state.members.values()].flatMap((m) => (isPerson(m) && rootOf(m.name, state.members) !== root ? [placeKey(dmPlace(root, m.name))] : []));
}

export function roomOfKey(state: Frozen<Seen>, me: string, key: string): Frozen<Room | null> {
  const id = ROOM_KEY.exec(key)?.[1];
  return id ? (roomsFor(state, me).find((r) => r.id === id) ?? null) : null;
}

export function spotOf(state: ChannelState, me: string, m: Pick<Message, "seq" | "room">): string {
  const place = state.placeOf.get(m.seq) ?? MAIN;
  if (place.kind !== "main") return placeKey(place);
  const other = messageSentTo(state, m, me) ? dmRoomWith(state, me, m) : undefined;
  if (other !== undefined) return placeKey(dmPlace(rootOf(me, state.members), other));
  const room = roomOfMessage(state, m);
  return room === GENERAL_ROOM ? "main" : roomKey(room);
}

export function roomWithPerson(state: ChannelState, me: string, name: string): string | undefined {
  const aim = aimAt(state, name);
  return aim?.person ? dmRoomFor(state, me, aim.pk) : undefined;
}

function hasLeft(state: ChannelState, me: string, name: string): boolean {
  const them = state.members.get(name);
  return !!them && !them.active && isPerson(them) && roomWithPerson(state, me, name) === undefined;
}

function membersOnly(state: ChannelState, me: string, place: Frozen<Place>): boolean {
  if (place.kind !== "dm") return false;
  const root = rootOf(me, state.members);
  if (!place.with.includes(root)) return false;
  return roomWithPerson(state, me, place.with[0] === root ? place.with[1] : place.with[0]) !== undefined;
}

function holdsStart(key: string, first: number): boolean {
  const place = placeFromKey(key);
  return first <= (place?.kind === "task" ? place.task : 1);
}

function shownIn(m: Message, state: ChannelState, me: string, key: string): boolean {
  return spotOf(state, me, m) === key && !isQuiet(m) && !ignored(state.trust.get(m.seq));
}

export function leadChatKey(state: Pick<ChannelState, "lead" | "members">, me: string): string | null {
  const root = rootOf(me, state.members);
  return state.lead && state.lead !== me && state.lead !== root ? placeKey(dmPlace(root, state.lead)) : null;
}

export function standLabel(state: ChannelState, me: string, key: string): string {
  if (isRoomKey(key)) return `#${roomOfKey(state, me, key)?.name ?? "room"}`;
  const p = placeFromKey(key);
  if (!p || p.kind === "main") return "#general";
  if (p.kind === "task") return taskId(p.task);
  const root = rootOf(me, state.members);
  const others = p.with.filter((n) => n !== root);
  return others.length === 1 ? `@${others[0]}` : p.with.map((n) => `@${n}`).join(" & ");
}

function standScope(state: ChannelState, me: string, key: string): StandScope {
  if (isRoomKey(key)) return { kind: "none" };
  const p = placeFromKey(key);
  if (!p || p.kind === "main") return { kind: "all" };
  if (p.kind === "task") return { kind: "task", task: p.task };
  const root = rootOf(me, state.members);
  const others = p.with.filter((n) => n !== root);
  return others.length === 1 ? { kind: "owner", owner: others[0]! } : { kind: "none" };
}

export function linesOf(state: ChannelState, me: string, messages: readonly Message[]) {
  const bySeq = new Map(messages.map((m) => [m.seq, m]));
  const repliesTo = new Map<number, Message[]>();
  for (const m of messages) for (const seq of m.re ?? []) repliesTo.set(seq, [...(repliesTo.get(seq) ?? []), m]);
  const decides = answersDecisions(state.members, me);
  const askedOfMe = (m: Frozen<Message>): boolean =>
    !m.permission && m.from !== me && answersAsk(state.members, m, me) && (!m.to?.length || m.to.includes(me) || m.to.includes("*") || (decides && !!m.esc && !m.handoff));
  const waiting = new Set(state.openAsks.filter(askedOfMe).map((m) => m.seq));
  const counted = (m: Message, replies: readonly Message[]): readonly Message[] =>
    replies.filter((r) => !ignored(state.trust.get(r.seq)) && (!state.tapToAnswer || !m.esc || !!r.pick || !!r.stepReply));
  const stepAnswerOf = (m: Message): MessageView["stepAnswer"] => {
    const r = counted(m, repliesTo.get(m.seq) ?? []).find((x) => x.kind !== "event" && x.from !== m.from && answersAsk(state.members, m, x.from));
    return r ? { by: r.from, outcome: r.stepReply?.outcome ?? null } : null;
  };
  const root = rootOf(me, state.members);
  const myself = (name: string) => name === me || rootOf(name, state.members) === root;
  const lead = state.lead && !myself(state.lead) ? state.lead : null;
  const now = (m: Message): Message => asShown(m, state);
  const knownTask = (id: number | null | undefined): number | null => (id != null && state.tasks.has(id) ? id : null);
  const current = messages.map(now);
  const stands = standsIn(current, lead, myself);
  const hidden = hiddenBy(stands);
  const nicknames = new Map([...state.members.values()].map((m) => [m.name, m.display || m.name]));
  const said = (text: string) => namedMarkdown(text, nicknames);
  const plain = (text: string) => named(preview(text), nicknames);

  const messageView = (first: Message, prev: Message | undefined): MessageView => {
    const m = now(first);
    const deleted = state.deleted.has(m.seq);
    const re = m.re?.length === 1 ? m.re[0]! : null;
    const quoted = re !== null && prev?.seq !== re ? bySeq.get(re) : undefined;
    const answer = m.choices?.length ? counted(m, repliesTo.get(m.seq) ?? []).find((r) => chosenOf(m, [r], decidersOf(state, m))) : undefined;
    const chosen = answer && chosenOf(m, [answer], decidersOf(state, m));
    const place = state.placeOf.get(m.seq);
    return {
      seq: m.seq,
      line: m.from === me ? m.id : null,
      from: m.from,
      at: m.rts ?? m.ts,
      kind: m.kind,
      body: m.body,
      shown: said(m.body),
      plain: plain(m.body),
      event: m.kind === "event",
      mine: myself(m.from),
      quote: quoted && quoted.kind !== "event" ? { seq: quoted.seq, from: quoted.from, words: oneLine(plain(now(quoted).body), QUOTE_CHARS), deleted: state.deleted.has(quoted.seq) } : null,
      choices: m.choices ?? [],
      chosen: chosen ? { choice: chosen.choice, by: chosen.by, seq: answer.seq } : null,
      waiting: waiting.has(m.seq),
      step: m.step ?? null,
      stepAnswer: m.step ? stepAnswerOf(m) : null,
      images: m.imgs?.length ?? 0,
      task: place?.kind === "task" ? place.task : knownTask(m.task),
      reactions: deleted ? [] : chipsFor(state, m.seq, me, (name) => state.members.get(name)?.display ?? name),
      membersOnly: state.rooms.get(roomOfMessage(state, m))?.dm === true,
      deleted,
      edited: !deleted && state.edits.has(m.seq),
    };
  };

  return { messageView, hidden, stands, current, myself, lead, said, plain, knownTask, decides };
}

export function roomView(r: RoomInput): RoomView {
  const { state, me } = r;
  const active = [...state.members.values()].filter((m) => m.active) as FoldMember[];
  const worn = agentColors(active.filter((m) => (m.kind ?? (m.owner ? "human" : "agent")) === "agent"));
  const { messageView, hidden, stands, current, myself, lead, said, plain, knownTask, decides } = linesOf(state, me, r.messages);
  const { decisions, escalations, questions } = asksFor(
    heldAsks(state).filter((m) => !m.permission),
    me,
    decides,
  );
  const root = rootOf(me, state.members);
  const here = placeFromKey(r.place) || roomOfKey(state, me, r.place) ? r.place : "main";
  const knownMessage = (seq: number | null): number | null => (seq !== null && seq > 0 && seq <= r.head ? seq : null);
  const visible = r.messages.filter((m) => shownIn(m, state, me, here) && !hidden(m));
  const general = here === "main" ? visible : r.messages.filter((m) => shownIn(m, state, me, "main") && !hidden(m));
  const shown = visible.slice(-SHOWN);
  const changed: ChangeView[] = [
    ...[...state.deleted.keys()].filter((seq) => r.told?.get(seq) !== DELETION).map((seq) => ({ seq, deleted: true, body: "", shown: "", plain: "" })),
    ...[...state.edits].filter(([seq, edit]) => r.told?.get(seq) !== edit.seq).map(([seq, { body }]) => ({ seq, deleted: false, body, shown: said(body), plain: plain(body) })),
  ].sort((a, b) => a.seq - b.seq);
  const messages = shown.map((m, i) => messageView(m, i > 0 ? shown[i - 1] : visible[visible.length - shown.length - 1]));
  const sideKey = leadChatKey(state, me);
  const sideAll = sideKey ? r.messages.filter((m) => shownIn(m, state, me, sideKey) && !hidden(m)) : [];
  const sideShown = sideAll.slice(-SHOWN);
  const side = sideShown.map((m, i) => messageView(m, i > 0 ? sideShown[i - 1] : sideAll[sideAll.length - sideShown.length - 1]));
  const lastChat = general.findLast((m) => m.kind !== "event");
  const lastIn = new Map<string, Message>();
  const lateIn = new Set<string>();
  const countIn = new Map<string, number>();
  const apart = new Map<string, number>();
  for (const m of r.messages) {
    if (m.kind === "event" || isQuiet(m) || ignored(state.trust.get(m.seq)) || hidden(m)) continue;
    const key = spotOf(state, me, m);
    lastIn.set(key, m);
    if (r.late?.has(m.seq) && !myself(m.from) && !state.deleted.has(m.seq)) lateIn.add(key);
    countIn.set(key, (countIn.get(key) ?? 0) + 1);
    if (state.placeOf.get(m.seq)?.kind === "main" && key.startsWith("dm:")) apart.set(key, (apart.get(key) ?? 0) + 1);
  }
  const nameOf = (name: string) => state.members.get(name)?.display ?? name;
  const keyOf = (m: Message) => spotOf(state, me, m);
  const roomKeys = roomKeysFor(state, me);
  const latest = lastPreview(
    r.messages.filter((m) => keyOf(m) !== sideKey && !hidden(m) && messageSentTo(state, m, me)),
    (seq) => state.trust.get(seq),
  );
  const latestIn = latest ? keyOf(latest) : "main";
  const rank = (key: string) => (key === "main" ? 0 : key === sideKey ? 1 : isRoomKey(key) ? 2 : 3);
  const roomPlace = (key: string): PlaceView | null => {
    const room = roomOfKey(state, me, key);
    if (!room) return null;
    const last = lastIn.get(key);
    return {
      key,
      kind: "room",
      title: room.name,
      with: [],
      withMe: true,
      task: null,
      lastSeq: last?.seq ?? 0,
      last: last ? messageView(last, undefined) : null,
      late: lateIn.has(key),
      count: countIn.get(key) ?? 0,
      done: false,
      membersOnly: room.members !== undefined,
      to: null,
      shut: null,
    };
  };
  const placeView = (key: string): PlaceView | null => {
    if (isRoomKey(key)) return roomPlace(key);
    const p = placeFromKey(key);
    if (!p || (p.kind === "task" && key !== here && state.tasks.get(p.task)?.archived)) return null;
    const last = lastIn.get(key);
    const summary = p.kind === "main" ? undefined : state.places.get(key);
    const withMe = p.kind !== "dm" || p.with.includes(root);
    const other = p.kind === "dm" && withMe ? (p.with.find((n) => n !== root) ?? root) : null;
    const title =
      p.kind === "main" ? r.title : p.kind === "task" ? `${taskId(p.task)} ${state.tasks.get(p.task)?.title ?? ""}`.trim() : other !== null ? nameOf(other) : p.with.map(nameOf).join(" & ");
    return {
      key,
      kind: p.kind,
      title,
      with: p.kind === "dm" ? [...p.with] : [],
      withMe,
      task: p.kind === "task" ? p.task : null,
      lastSeq: Math.max(summary?.last ?? 0, last?.seq ?? 0),
      last: last ? messageView(last, undefined) : null,
      late: lateIn.has(key),
      count: summary ? summary.count + (apart.get(key) ?? 0) : (countIn.get(key) ?? 0),
      done: p.kind === "task" && (!!summary?.done || state.tasks.get(p.task)?.state === "done"),
      membersOnly: membersOnly(state, me, p),
      to: other === null ? null : (aimAt(state, other) ?? null),
      shut: !withMe ? "others" : other !== null && hasLeft(state, me, other) ? "left" : null,
    };
  };
  const others = [...state.places.keys(), ...lastIn.keys()].filter((k) => k !== "main" && k !== sideKey);
  const placeKeys = ["main", ...(sideKey ? [sideKey] : []), ...roomKeys, ...(here !== "main" ? [here] : []), ...others];
  const places = [...new Set(placeKeys)]
    .flatMap((k) => {
      const v = placeView(k);
      return v ? [v] : [];
    })
    .sort((a, b) => rank(a.key) - rank(b.key) || b.lastSeq - a.lastSeq);
  const tasks: TaskView[] = [...state.tasks.values()]
    .filter((t) => !t.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((t) => ({
      id: t.id,
      title: t.title,
      state: t.state === "landing" ? "review" : t.state,
      owner: t.owner ?? null,
      review: t.review ?? null,
      updatedAt: t.updatedAt,
      createdAt: t.createdAt,
      last: t.notes.at(-1)?.text ?? null,
      archived: !!t.archived,
      since: t.state === "doing" && t.owner && t.clock?.key.startsWith(`${t.owner}|work|`) ? t.clock.at : null,
    }));
  const asks: Frozen<AskView[]> = [...decisions, ...escalations, ...questions].map((m) => {
    const place = state.placeOf.get(m.seq);
    return {
      seq: m.seq,
      from: m.from,
      body: m.body,
      shown: said(m.body),
      plain: plain(m.body),
      at: m.rts ?? m.ts,
      label: askLabel(m, me),
      choices: m.choices ?? [],
      task: place?.kind === "task" ? place.task : null,
      place: spotOf(state, me, m),
      readByAll: besideTheirRoom(state, me, m.from, m),
    };
  });

  const mine = state.members.get(me);
  const person = (mine?.kind ?? (mine?.owner ? "human" : "agent")) === "human";
  const reviews: ReviewView[] = reviewsFor(state.tasks.values(), me, person).map((t) => ({
    task: t.id,
    title: t.title,
    by: t.owner ?? t.workedBy.at(-1) ?? null,
    owner: t.owner ?? null,
    at: openRound(t)?.ts ?? t.updatedAt,
    on: shownOf(state, t),
  }));

  const stand = standView(standLabel(state, me, here), lead, stands, current, plain, standBoard(tasks, standScope(state, me, here)));

  return {
    code: r.code,
    roomId: roomIdOf(r.code),
    title: r.title,
    icon: iconView(r.icon, r.title),
    me,
    root,
    isOwner: r.isOwner,
    connection: r.connection,
    gone: r.gone,
    error: r.error,
    head: r.head,
    whole: holdsStart(here, r.first) && shown.length === visible.length,
    hold: state.hold ? (state.hold.note ?? "") : null,
    charter: state.charter?.text ?? null,
    lead: state.lead,
    members: active.map((m) => memberView(m, state, r.online, worn)),
    messages,
    changed,
    side,
    sideKey,
    sideWhole: sideKey !== null && holdsStart(sideKey, r.first) && sideShown.length === sideAll.length,
    tasks,
    asks,
    reviews,
    needs: (r.needs ?? []).map((n) => (n.kind === "permission" ? { ...n, task: knownTask(n.task) } : n)),
    last: lastChat ? messageView(lastChat, undefined) : null,
    latest: latest ? messageView(latest, undefined) : null,
    latestIn,
    place: here,
    places,
    stand: { ...stand, report: stand.report && { ...stand.report, lines: stand.report.lines.map((l) => ({ ...l, task: knownTask(l.task), seq: knownMessage(l.seq) })) } },
  };
}
