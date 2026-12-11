import { beforeAll, describe, expect, test } from "bun:test";
import type { Identity } from "@kiwi/core/identity.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { HISTORIES, outcomeOf, people, signedLog, type Outcome } from "./fixtures/spec-room-histories.ts";
import oldFold from "./fixtures/spec-rooms-old-fold.json";

const NOW = 1_700_000_000_000 + 10_000_000;
let ids: Record<string, Identity>;
let roster: Roster;

beforeAll(async () => {
  ({ ids, roster } = await people());
});

const before = oldFold as Record<string, Outcome>;

describe("an app that knows spec rooms folds every history the way an older one does", () => {
  for (const [name, h] of Object.entries(HISTORIES))
    test(`${name}: the same messages refused, the same rooms, and every message in the same room on the wire`, async () => {
      const log = await signedLog(ids, h.drafts);
      expect(outcomeOf(fold(log, roster, NOW, h.floor ?? null), log)).toEqual(before[name]!);
    });
});

describe("spec rooms keep to their own ids", () => {
  test("a spec's room is spec:N, which no room event or message can name, and a deleted spec approved again gets the same one back", async () => {
    const log = await signedLog(ids, HISTORIES["talk, task threads, a re-approval, a delete and a new spec on the same ask"]!.drafts, true);
    const s = fold(log, roster, NOW);
    expect([...s.rooms.values()].filter((r) => r.spec !== undefined).map((r) => r.id)).toEqual(["spec:1"]);
    expect(s.specs.get(1)?.room).toBe("spec:1");
    // seq 6 (an agent's reply in the spec's room) is left out: with the v2 switch on, the main-chat rule refuses it.
    expect([5, 9, 15, 16].map((seq) => s.roomOf.get(seq))).toEqual(["spec:1", "spec:1", "spec:1", "spec:1"]);
    expect(s.roomOf.get(1)).toBe("general");
  });

  test("rooms people make called spec-N, or named like a spec's room, stay plain rooms beside it", async () => {
    const log = await signedLog(ids, HISTORIES["rooms people make with a spec room's id or name"]!.drafts, true);
    const s = fold(log, roster, NOW);
    expect(s.rooms.get("spec:2")).toMatchObject({ name: "export-annotations-as-csv", spec: 2 });
    expect(s.rooms.get("spec-2")?.spec).toBeUndefined();
    expect(s.roomOf.get(10)).toBe("spec:2");
  });

  test("a spec asked outside #general opens no room: its talk stays where it was asked", async () => {
    const log = await signedLog(ids, HISTORIES["a spec asked in another room"]!.drafts);
    const s = fold(log, roster, NOW);
    expect(s.specs.get(2)?.room).toBeUndefined();
    expect([...s.rooms.values()].some((r) => r.spec !== undefined)).toBe(false);
  });

  test("folding again over a settings floor gives the same spec rooms and the same rooms for every message", async () => {
    const log = await signedLog(ids, HISTORIES["talk, task threads, a re-approval, a delete and a new spec on the same ask"]!.drafts);
    const s = fold(log, roster, NOW);
    const floor = { since: log.length, list: [{ id: "general", name: "general" }] };
    const again = fold(log, roster, NOW, floor);
    expect([...again.rooms.keys()].sort()).toEqual([...s.rooms.keys()].sort());
    expect([...again.roomOf]).toEqual([...s.roomOf]);
  });
});
