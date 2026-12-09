import { describe, expect, test } from "bun:test";
import { forkKickoff, forkName, forkPoint, forkSeats, specOfRoom } from "@kiwi/core/fork.ts";
import { cleanForkedFrom } from "@kiwi/core/protocol.ts";
import type { Turn } from "@kiwi/core/turns.ts";
import { forkTime } from "../src/cli/commands/spawn.ts";

const turn = (seq: number, seat: string, at: number, commit: string | null): Turn => ({ seq, at, seat, session: `s${seq}`, commit });

describe("forking a room", () => {
  test("the fork point is the last commit a spec seat recorded at or before the time", () => {
    const turns = [turn(1, "fox", 100, "aaaaaaa"), turn(2, "owl", 200, "bbbbbbb"), turn(3, "fox", 300, null), turn(4, "elk", 350, "ccccccc"), turn(5, "fox", 400, "ddddddd")];
    const seats = new Set(["fox", "owl"]);
    expect(forkPoint(turns, seats, 350)?.commit).toBe("bbbbbbb");
    expect(forkPoint(turns, seats, 400)?.commit).toBe("ddddddd");
    expect(forkPoint(turns, new Set(), 360)?.commit).toBe("ccccccc");
    expect(forkPoint(turns, seats, 50)).toBeNull();
  });

  test("a spec's seats are its task owners and the lead, and none when no task has an owner", () => {
    expect([...forkSeats(["fox", undefined, "owl", "fox"], "lead")].sort()).toEqual(["fox", "lead", "owl"]);
    expect(forkSeats([undefined], "lead").size).toBe(0);
  });

  test("a fork is named after its room, and the next one gets a number", () => {
    expect(forkName([{ name: "history" }], "history")).toBe("history-fork");
    expect(forkName([{ name: "history" }, { name: "History-Fork" }], "history")).toBe("history-fork-2");
    const long = "a".repeat(40);
    expect(forkName([], long)).toBe(`${"a".repeat(35)}-fork`);
  });

  test("spec rooms are spec:N; a fork mark is kept only when well formed", () => {
    expect(specOfRoom("spec:83")).toBe(83);
    expect(specOfRoom("design01")).toBeNull();
    expect(cleanForkedFrom({ room: "spec:83", at: 5 })).toEqual({ room: "spec:83", at: 5 });
    expect(cleanForkedFrom({ room: "spec:83", at: 1.5 })).toBeUndefined();
    expect(cleanForkedFrom({ room: "x".repeat(65), at: 5 })).toBeUndefined();
    expect(cleanForkedFrom("spec:83")).toBeUndefined();
  });

  test("the kickoff tells the new agent its branch, commit and what to carry on", () => {
    const text = forkKickoff({ handle: "calm-heron", room: "history", at: Date.UTC(2026, 11, 9, 14, 30), commit: "0123456789abcdef", branch: "kiwi/fork-calm-heron", ask: 83 });
    expect(text).toStartWith("@calm-heron this room forks #history as it stood at 2026-12-09T14:30:00.000Z.");
    expect(text).toContain("`kiwi/fork-calm-heron`, cut at `0123456789ab`");
    expect(text).toContain("Carry spec #83 on");
  });

  test("--at takes a past time, as ms or a date", () => {
    const now = Date.UTC(2026, 11, 9, 15);
    expect(forkTime(undefined, now)).toBe(now);
    expect(forkTime("1765290000000", now)).toBe(1765290000000);
    expect(forkTime("2026-12-09T14:30:00Z", now)).toBe(Date.UTC(2026, 11, 9, 14, 30));
    expect(forkTime("2027-01-01", now)).toBeNull();
    expect(forkTime("soon", now)).toBeNull();
  });
});
