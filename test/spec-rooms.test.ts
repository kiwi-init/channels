import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { GENERAL_ROOM, type Event, type Message } from "@kiwi/core/protocol.ts";
import { recipients } from "@kiwi/core/receipts.ts";
import { formatSpec, formatSpecs, planningText } from "@kiwi/core/spec-lines.ts";
import { findRoom, fold, wireRoom, type ChannelState, type Roster } from "@kiwi/core/state.ts";

const T0 = 1_700_000_000_000;
const ids: Record<string, Identity> = {};
let roster: Roster;

type Draft = Omit<Message, "seq" | "rts" | "sigOk" | "v" | "id" | "ts" | "pk" | "sig">;

// Spec rooms are how a v2 channel lays out its specs: every log here starts with the switch the v2 app turns on, at seq 0
// so the asks keep their numbers.
async function signedLog(drafts: Draft[], v2 = true): Promise<Message[]> {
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

const say = (from: string, body: string, more: Partial<Draft> = {}): Draft => ({ from, kind: "msg", body, ...more });
const ev = (from: string, e: Event, re?: number): Draft => ({ from, kind: "event", body: "", ev: e, ...(re ? { re: [re] } : {}) });
const write = (from: string, ask: number, text: string) => ev(from, { op: "spec.set", ask, text });
const approve = (from: string, ask: number, v: number) => ev(from, { op: "spec.approve", ask, v });

const SPEC = ["# Export annotations as CSV", "", "## Done when", "- [ ] PR merged with ci-ok"].join("\n");

const roomOf = (s: ChannelState, seq: number) => s.roomOf.get(seq) ?? GENERAL_ROOM;

beforeAll(async () => {
  for (const n of ["jow", "ana", "lead", "dev", "ops"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jow", pk: ids.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "ana", pk: ids.ana!.pk, owner: false, at: 0, active: true, kind: "human" },
    { name: "lead", pk: ids.lead!.pk, owner: false, at: 0, active: true, kind: "agent", role: "lead" },
    { name: "dev", pk: ids.dev!.pk, owner: false, at: 0, active: true, kind: "agent" },
    { name: "ops", pk: ids.ops!.pk, owner: false, at: 0, active: true, kind: "agent" },
  ];
});

describe("an approved spec becomes a room", () => {
  test("approving a spec opens its room, named for it and bound to it both ways", async () => {
    const s = fold(await signedLog([say("ana", "can we get the labels out as a spreadsheet?"), write("lead", 1, SPEC), approve("ana", 1, 2)]), roster, T0);
    const room = s.specs.get(1)?.room;
    expect(room).toBe("spec:1");
    expect(s.rooms.get("spec:1")).toMatchObject({ id: "spec:1", name: "export-annotations-as-csv", createdBy: "ana", spec: 1 });
  });

  test("a spec that isn't approved has no room, and approving it again after a change keeps the one it has", async () => {
    const draft = fold(await signedLog([say("ana", "labels out?"), write("lead", 1, SPEC)]), roster, T0);
    expect(draft.specs.get(1)?.room).toBeUndefined();
    expect([...draft.rooms.values()].some((r) => r.spec !== undefined)).toBe(false);
    const again = fold(await signedLog([say("ana", "labels out?"), write("lead", 1, SPEC), approve("ana", 1, 2), write("lead", 1, `${SPEC}\n- [ ] docs`), approve("ana", 1, 4)]), roster, T0);
    expect([...again.rooms.values()].filter((r) => r.spec === 1).map((r) => r.id)).toEqual(["spec:1"]);
  });

  test("talk about the spec after approval lands in its room; before approval it stays in #general", async () => {
    const s = fold(
      await signedLog([
        say("ana", "labels out?"),
        write("lead", 1, SPEC),
        say("jow", "does it need the 3D labels too?", { re: [1] }),
        approve("ana", 1, 2),
        say("ana", "no, flat ones only", { re: [1] }),
        say("jow", "ok", { re: [5] }),
      ]),
      roster,
      T0,
    );
    expect(roomOf(s, 3)).toBe(GENERAL_ROOM);
    expect(roomOf(s, 5)).toBe("spec:1");
    expect(roomOf(s, 6)).toBe("spec:1");
  });

  test("the threads of tasks filed under the spec are in its room, and an explicit room still wins", async () => {
    const s = fold(
      await signedLog([
        say("ana", "labels out?"),
        write("lead", 1, SPEC),
        approve("ana", 1, 2),
        ev("lead", { op: "task.add", title: "CSV writer" }, 1),
        ev("dev", { op: "task.claim", task: 4 }),
        say("dev", "writer is up", { task: 4 }),
        ev("jow", { op: "room.create", id: "ops", name: "ops" }),
        say("ana", "unrelated", { room: "ops" }),
      ]),
      roster,
      T0,
    );
    expect(roomOf(s, 6)).toBe("spec:1");
    expect(s.placeOf.get(6)).toEqual({ kind: "task", task: 4 });
    expect(roomOf(s, 8)).toBe("ops");
  });

  test("a room already called the spec's name gets the spec's number on it", async () => {
    const s = fold(
      await signedLog([ev("jow", { op: "room.create", id: "csv", name: "export-annotations-as-csv" }), say("ana", "labels out?"), write("lead", 2, SPEC), approve("ana", 2, 3)]),
      roster,
      T0,
    );
    expect(s.rooms.get("spec:2")?.name).toBe("export-annotations-as-csv-2");
  });

  test("a word in the spec's room reaches the agents on the spec, not every agent", async () => {
    const log = await signedLog([
      say("ana", "labels out?"),
      write("lead", 1, SPEC),
      approve("ana", 1, 2),
      ev("lead", { op: "task.add", title: "CSV writer" }, 1),
      ev("dev", { op: "task.claim", task: 4 }),
      say("ana", "remember the BOM for Excel", { re: [1] }),
    ]);
    const s = fold(log, roster, T0);
    expect(
      recipients(
        log.find((m) => m.seq === 6)!,
        s,
      ).sort(),
    ).toEqual(["dev", "lead"]);
  });

  test("a spec's room never rides the wire: a word sent there is a reply to the spec's ask, so an older app folds it the same", async () => {
    const log = await signedLog([say("ana", "labels out?"), write("lead", 1, SPEC), approve("ana", 1, 2), say("ana", "flat ones only", { re: [1] })]);
    const s = fold(log, roster, T0);
    expect(wireRoom(s, "spec:1")).toEqual({ spec: 1 });
    expect(wireRoom(s, GENERAL_ROOM)).toEqual({ room: GENERAL_ROOM });
    expect(findRoom(s, "export-annotations-as-csv")?.id).toBe("spec:1");
    expect(log.some((m) => m.room !== undefined)).toBe(false);
    expect(s.rejected.size).toBe(0);
  });

  test("kiwi specs, spec show and the planning brief name the spec's room", async () => {
    const s = fold(await signedLog([say("ana", "labels out?"), write("lead", 1, SPEC), approve("ana", 1, 2)]), roster, T0);
    const spec = s.specs.get(1)!;
    expect(formatSpecs(s)).toStartWith("#1 Export annotations as CSV (#export-annotations-as-csv) · approved");
    expect(formatSpec(s, spec)).toContain("its room: #export-annotations-as-csv, where its talk and its tasks' threads land");
    expect(planningText(s, spec)).toContain("kiwi send --to '#spec:1'");
  });
});

describe("a v1 channel keeps its specs in main (spec rooms are the v2 layout)", () => {
  test("approving a spec in a channel the v2 app didn't start opens no room, and its talk and task threads stay where they were", async () => {
    const log = await signedLog(
      [
        say("ana", "labels out?"),
        write("lead", 1, SPEC),
        approve("ana", 1, 2),
        ev("lead", { op: "task.add", title: "CSV writer" }, 1),
        ev("dev", { op: "task.claim", task: 4 }),
        say("ana", "remember the BOM for Excel", { re: [1] }),
        say("dev", "on it", { task: 4 }),
      ],
      false,
    );
    const s = fold(log, roster, T0);
    expect(s.specs.get(1)?.room).toBeUndefined();
    expect([...s.rooms.values()].some((r) => r.spec !== undefined)).toBe(false);
    expect(roomOf(s, 6)).toBe(GENERAL_ROOM);
    expect(roomOf(s, 7)).toBe(GENERAL_ROOM);
    expect(planningText(s, s.specs.get(1)!)).not.toContain("its room");
  });
});
