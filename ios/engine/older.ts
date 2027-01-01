import type { CachedRow, Unread } from "@kiwi/core/cache-row.ts";
import { GENERAL_ROOM, ignored, isQuiet, type Message } from "@kiwi/core/protocol.ts";
import { sentTo } from "@kiwi/core/room-rules.ts";
import { sameAuthor, type ChannelState } from "@kiwi/core/state.ts";
import { filedIn, ownPlace, placeParent, surelyIn } from "@kiwi/core/state/places.ts";
import type { Edit, Frozen, Place } from "@kiwi/core/state/types.ts";

import type { OlderRows } from "../../desktop/src/bridge.ts";
import { linesOf, spotOf } from "./view.ts";
import type { OlderView } from "./wire.ts";

const PAGE = 200;
const PAGES = 5;
const ENOUGH = 50;
const SEEN_MOST = 4_000;
const MINUTE_MS = 60_000;
const PAGES_A_MINUTE = 30;

interface Now {
  state: ChannelState;
  places: unknown;
  me: string;
  head: number;
  held: readonly Message[];
}

interface Source {
  now: () => Now;
  rows: (before: number, limit: number) => Promise<OlderRows>;
  open: (rows: CachedRow[]) => Promise<(Message | Unread | null)[]>;
}

type Filed = { kind: "in"; room: string; place: Frozen<Place> } | { kind: "unsure" } | { kind: "out" };

const OUT: Filed = { kind: "out" };

function restOf(e: unknown): number | null {
  if (!(e instanceof Error) || !("status" in e) || e.status !== 429) return null;
  return "retryAfter" in e && typeof e.retryAfter === "number" ? Math.max(1_000, e.retryAfter * 1_000) : MINUTE_MS;
}

function filing({ state, places, me }: Now): (m: Message) => Filed {
  const filed = filedIn(state, places);
  const placeOf = (m: Message): Frozen<Place> | undefined => {
    const known = filed.placeOf.get(m.seq);
    if (known) return known;
    const named = (m.task === undefined || state.tasks.has(m.task)) && (!m.dm || (m.to ?? []).every((name) => state.members.has(name)));
    return placeParent(m) === undefined && named ? ownPlace(state, m) : undefined;
  };
  return (m) => {
    const trust = state.trust.get(m.seq);
    if (isQuiet(m) || !m.sigOk || ignored(trust) || (m.ev?.op === "room.msg" && !m.sealed)) return OUT;
    const unsure: Filed = m.kind === "event" && places ? OUT : { kind: "unsure" };
    if (trust === undefined && !filed.holds(m.seq) && state.chatBy.get(m.seq) !== m.from) return unsure;
    const place = placeOf(m);
    const room = m.sealed?.room ?? surelyIn(state, places, m);
    if (!place || room === undefined) return unsure;
    return room === GENERAL_ROOM || sentTo(state.rooms.get(room), me, state.members) ? { kind: "in", room, place } : OUT;
  };
}

function refusedEdit(state: ChannelState, e: Message): boolean {
  const goneAt = e.pk === undefined ? undefined : state.gone.get(e.pk);
  return !e.sigOk || ignored(state.trust.get(e.seq)) || state.rejected.has(e.seq) || (goneAt !== undefined && e.seq > goneAt);
}

function fileAll(now: Now, all: readonly Message[]): { at: ChannelState; sure: Message[]; unsure: Set<number> } {
  const { state } = now;
  const file = filing(now);
  const into = new Map<number, { m: Message; room: string; place: Frozen<Place> }>();
  const unsure = new Set<number>();
  for (const m of all) {
    const f = file(m);
    if (f.kind === "in") into.set(m.seq, { m, room: f.room, place: f.place });
    else if (f.kind === "unsure") unsure.add(m.seq);
  }
  const edits = new Map<number, Edit>();
  const doubtful = new Map<number, number>();
  for (const e of all) {
    if (e.ev?.op !== "msg.edit" || refusedEdit(state, e)) continue;
    const m = into.get(e.ev.seq)?.m;
    if (!m || e.seq <= m.seq || !state.chatBy.has(m.seq) || !sameAuthor(state.members.get(m.from), state.members.get(e.from))) continue;
    if (state.trust.has(e.seq)) edits.set(m.seq, { body: e.ev.body, at: e.rts ?? e.ts, seq: e.seq });
    else doubtful.set(m.seq, e.seq);
  }
  for (const [seq, edit] of state.edits) if (into.has(seq) && edit.seq >= (edits.get(seq)?.seq ?? 0)) edits.set(seq, edit);
  for (const [seq, by] of doubtful) {
    if ((edits.get(seq)?.seq ?? 0) > by || state.deleted.has(seq)) continue;
    into.delete(seq);
    unsure.add(seq);
  }
  const sure = [...into.values()];
  const at = { ...state, edits, placeOf: new Map(sure.map(({ m, place }) => [m.seq, place])), roomOf: new Map(sure.map(({ m, room }) => [m.seq, room])) };
  return { at, sure: sure.map(({ m }) => m), unsure };
}

export class Older {
  private place = "";
  private low = Infinity;
  private dropped = Infinity;
  private seen: Message[] = [];
  private locked: number[] = [];
  private end: OlderView["end"] = "more";
  private walk = 0;
  private running: { key: string; done: Promise<OlderView> } | null = null;
  private asked: number[] = [];
  private restUntil = 0;

  constructor(private readonly from: Source) {}

  forget(place = ""): void {
    if (place && place === this.place) return;
    this.place = place;
    this.low = Infinity;
    this.dropped = Infinity;
    this.seen = [];
    this.locked = [];
    this.end = "more";
    this.walk++;
  }

  leaves(messages: readonly Message[]): void {
    if (this.low !== Infinity) this.keep(messages);
  }

  read(place: string, before: number): Promise<OlderView> {
    const key = `${place} ${before}`;
    const last = this.running;
    if (last?.key === key) return last.done;
    const look = () => this.look(place, before);
    const done = last ? last.done.then(look, look) : look();
    const running = { key, done };
    this.running = running;
    const over = (): void => {
      if (this.running === running) this.running = null;
    };
    done.then(over, over);
    return done;
  }

  line(seq: number): Message | undefined {
    const m = this.seen.find((x) => x.seq === seq);
    return m && filing(this.from.now())(m).kind === "in" ? m : undefined;
  }

  private async look(place: string, before: number): Promise<OlderView> {
    this.forget(place);
    if (before > this.dropped) {
      this.forget();
      this.place = place;
    }
    const { walk } = this;
    if (this.floor() <= 1) this.end = "start";
    let view = this.view(before);
    let wait = 0;
    let error: string | null = null;
    for (let pages = 0; pages < PAGES && this.end === "more" && view.messages.length < ENOUGH; pages++) {
      wait = this.wait();
      if (wait) break;
      try {
        await this.page();
      } catch (e) {
        const rest = restOf(e);
        if (rest === null && !pages && !view.messages.length) throw e;
        if (rest !== null) this.restUntil = Date.now() + rest;
        else error = e instanceof Error ? e.message : String(e);
        wait = rest ?? 0;
        break;
      }
      if (walk !== this.walk) return { messages: [], before, end: "more", left: 0, wait: 0, error: null };
      view = this.view(before);
      await new Promise((next) => setTimeout(next, 0));
    }
    return { ...view, wait, error };
  }

  private async page(): Promise<void> {
    const top = this.floor();
    this.asked.push(Date.now());
    const { rows, done } = await this.from.rows(top, PAGE);
    if (!rows.length && !done) throw new Error("older messages can't be opened here yet");
    const opened = rows.length ? await this.from.open(rows) : [];
    this.keep(opened.filter((m): m is Message => !!m && !("unread" in m)));
    for (const [i, m] of opened.entries()) if (!m || "unread" in m) this.locked.push(rows[i]!.seq);
    this.low = Math.max(1, top - PAGE);
    if (done) this.end = rows.some((r) => r.seq === 1) ? "start" : "gone";
  }

  private keep(messages: readonly Message[]): void {
    const all = new Map([...this.seen, ...messages].map((m) => [m.seq, m]));
    const lines = [...all.values()].sort((a, b) => a.seq - b.seq);
    this.dropped = Math.min(this.dropped, lines[SEEN_MOST]?.seq ?? Infinity);
    this.seen = lines.filter((m, i) => i < SEEN_MOST || m.ev?.op === "msg.edit");
  }

  private floor(): number {
    const { held, head } = this.from.now();
    return Math.min(this.low, held[0]?.seq ?? head + 1);
  }

  private wait(): number {
    const now = Date.now();
    this.asked = this.asked.filter((at) => now - at < MINUTE_MS);
    const own = this.asked.length < PAGES_A_MINUTE ? 0 : this.asked[0]! + MINUTE_MS - now;
    return Math.max(0, own, this.restUntil - now);
  }

  private view(before: number): OlderView {
    const now = this.from.now();
    const first = now.held[0]?.seq ?? Infinity;
    const { at, sure, unsure } = fileAll(now, [...this.seen.filter((m) => m.seq < first), ...now.held]);
    const { messageView, hidden } = linesOf(at, now.me, sure);
    const all = sure.filter((m) => m.seq < before && spotOf(at, now.me, m) === this.place && !hidden(m));
    const lines = all.length > ENOUGH + PAGE ? all.slice(-ENOUGH) : all;
    const more = lines.length < all.length;
    const next = more ? lines[0]!.seq : this.end === "more" ? this.floor() : 1;
    const left = new Set([...unsure, ...this.locked].filter((seq) => seq >= next && seq < before));
    return { messages: lines.map((m, i) => messageView(m, lines[i - 1])), before: next, end: more ? "more" : this.end, left: left.size, wait: 0, error: null };
  }
}
