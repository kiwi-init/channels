import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { GENERAL_ROOM, MAX_ROOMS, type Event, type Message } from "@kiwi/core/protocol.ts";
import type { ChannelState, Roster, RoomsFloor } from "@kiwi/core/state.ts";

const T0 = 1_700_000_000_000;

type Draft = Omit<Message, "seq" | "rts" | "sigOk" | "v" | "id" | "ts" | "pk" | "sig">;

const say = (from: string, body: string, more: Partial<Draft> = {}): Draft => ({ from, kind: "msg", body, ...more });
const ev = (from: string, e: Event, re?: number): Draft => ({ from, kind: "event", body: "", ev: e, ...(re ? { re: [re] } : {}) });
const write = (ask: number, text = SPEC) => ev("lead", { op: "spec.set", ask, text });
const approve = (ask: number, v: number) => ev("ana", { op: "spec.approve", ask, v });

const SPEC = ["# Export annotations as CSV", "", "## Done when", "- [ ] PR merged with ci-ok"].join("\n");

export interface History {
  drafts: Draft[];
  floor?: RoomsFloor;
}

const capped: Draft[] = [
  say("ana", "labels out?"),
  write(1),
  approve(1, 2),
  ...Array.from({ length: MAX_ROOMS + 1 }, (_, i) => ev("jow", { op: "room.create", id: `r${i}`, name: `room-${i}` })),
  say("dev", "still one room too many", { room: `r${MAX_ROOMS}` }),
];

export const HISTORIES: Record<string, History> = {
  "talk, task threads, a re-approval, a delete and a new spec on the same ask": {
    drafts: [
      say("ana", "labels out?"),
      write(1),
      say("dev", "3D labels too?", { re: [1] }),
      approve(1, 2),
      say("ana", "flat ones only", { re: [1] }),
      say("dev", "ok", { re: [5] }),
      ev("lead", { op: "task.add", title: "CSV writer" }, 1),
      ev("dev", { op: "task.claim", task: 7 }),
      say("dev", "writer is up", { task: 7 }),
      write(1, `${SPEC}\n- [ ] docs`),
      approve(1, 10),
      ev("jow", { op: "spec.delete", ask: 1 }),
      write(1),
      approve(1, 13),
      say("ana", "back on", { re: [1] }),
      say("dev", "on it", { task: 7 }),
    ],
  },
  "rooms people make with a spec room's id or name": {
    drafts: [
      ev("jow", { op: "room.create", id: "spec-2", name: "spec-two" }),
      say("ana", "labels out?"),
      write(2),
      approve(2, 3),
      say("ana", "in the room called spec-2", { room: "spec-2" }),
      ev("jow", { op: "room.rename", id: "spec-2", name: "export-annotations-as-csv" }),
      ev("jow", { op: "room.create", id: "spec-1", name: "one" }),
      ev("jow", { op: "room.create", id: "csv", name: "export-annotations-as-csv" }),
      ev("jow", { op: "room.create", id: "csv2", name: "export-annotations-as-csv-2" }),
      say("ana", "flat ones only", { re: [2] }),
      say("dev", "and here", { room: "csv2" }),
    ],
  },
  "the main chat kept to the coordinator": {
    drafts: [
      ev("jow", { op: "main.lead.set", on: true }),
      say("ana", "labels out?"),
      write(2),
      approve(2, 3),
      say("dev", "3D labels too?", { re: [2] }),
      say("lead", "flat ones", { re: [2] }),
      say("dev", "ok", { re: [6] }),
      ev("lead", { op: "task.add", title: "CSV writer" }, 2),
      ev("dev", { op: "task.claim", task: 8 }),
      say("dev", "writer is up", { task: 8 }),
      say("dev", "and tested", { re: [10] }),
      say("ana", "thanks", { re: [6] }),
    ],
  },
  "a spec asked in another room": {
    drafts: [
      ev("jow", { op: "room.create", id: "design", name: "design" }),
      say("ana", "labels out?", { room: "design" }),
      write(2),
      approve(2, 3),
      say("dev", "flat ones?", { re: [2] }),
      ev("lead", { op: "task.add", title: "CSV writer" }, 2),
      ev("dev", { op: "task.claim", task: 6 }),
      say("dev", "writer is up", { task: 6 }),
      say("ana", "in general"),
    ],
  },
  "the room cap": { drafts: capped },
  "a settings floor written after the spec's room opened": {
    drafts: [ev("jow", { op: "room.create", id: "design", name: "design" }), say("ana", "labels out?"), write(2), approve(2, 3), say("ana", "flat ones only", { re: [2] })],
    floor: {
      since: 5,
      list: [
        { id: GENERAL_ROOM, name: GENERAL_ROOM },
        { id: "design", name: "design" },
      ],
    },
  },
};

export async function people(): Promise<{ ids: Record<string, Identity>; roster: Roster }> {
  const ids: Record<string, Identity> = {};
  for (const n of ["jow", "ana", "lead", "dev"]) ids[n] = await generateIdentity(n);
  return {
    ids,
    roster: [
      { name: "jow", pk: ids.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
      { name: "ana", pk: ids.ana!.pk, owner: false, at: 0, active: true, kind: "human" },
      { name: "lead", pk: ids.lead!.pk, owner: false, at: 0, active: true, kind: "agent", role: "lead" },
      { name: "dev", pk: ids.dev!.pk, owner: false, at: 0, active: true, kind: "agent" },
    ],
  };
}

/** v2: start the log with the switch the v2 app turns on for its channels (at seq 0, so every other seq stays put): only there do approved specs get rooms. */
export async function signedLog(ids: Record<string, Identity>, drafts: Draft[], v2 = false): Promise<Message[]> {
  const out: Message[] = [];
  if (v2) {
    const p = await sign(ids.jow!, { v: 1 as const, id: crypto.randomUUID(), ts: T0 - 1_000, from: "jow", kind: "event", body: "", ev: { op: "main.lead.set", on: true } });
    out.push({ ...p, seq: 0, rts: T0 - 1_000, sigOk: await verify(p) } as Message);
  }
  for (const [i, d] of drafts.entries()) {
    const ts = T0 + i * 1_000;
    const p = await sign(ids[d.from]!, { v: 1 as const, id: crypto.randomUUID(), ts, ...d });
    out.push({ ...p, seq: i + 1, rts: ts, sigOk: await verify(p) } as Message);
  }
  return out;
}

export interface Outcome {
  refused: number[];
  rooms: { id: string; name: string }[];
  roomOf: Record<number, string>;
  lead: string | null;
}

export function outcomeOf(state: Pick<ChannelState, "rejected" | "rooms" | "roomOf" | "lead">, log: readonly Message[]): Outcome {
  const spec = (id: string) => (state.rooms.get(id) as { spec?: number } | undefined)?.spec !== undefined;
  return {
    refused: [...state.rejected.keys()].sort((a, b) => a - b),
    rooms: [...state.rooms.values()]
      .filter((r) => !spec(r.id))
      .map((r) => ({ id: r.id, name: r.name }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    roomOf: Object.fromEntries(
      log.filter((m) => m.kind !== "event" && !state.rejected.has(m.seq)).map((m) => [m.seq, spec(state.roomOf.get(m.seq) ?? GENERAL_ROOM) ? GENERAL_ROOM : (state.roomOf.get(m.seq) ?? GENERAL_ROOM)]),
    ),
    lead: state.lead ?? null,
  };
}
