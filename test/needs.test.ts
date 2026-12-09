import { describe, expect, test } from "bun:test";
import { cleanNeeds, fits, missingFor } from "@kiwi/core/needs.ts";
import type { ChannelState } from "@kiwi/core/state.ts";

type Seat = { name: string; kind: "agent" | "human" | "computer"; active: boolean; card?: { os?: string; arch?: string; tools?: string[] } };

const members = (seats: Seat[]) => ({ members: new Map(seats.map((s) => [s.name, s])) }) as unknown as Pick<ChannelState, "members">;

const mac = { os: "macos", arch: "arm64", tools: ["xcode", "docker"] };
const linux = { os: "linux", arch: "x64", tools: ["gpu", "docker"] };

describe("what a task needs, against what a seat's machine has", () => {
  test("needs are lower-case words, given as a list or as text, without repeats", () => {
    expect(cleanNeeds(" Xcode, gpu  xcode ")).toEqual(["xcode", "gpu"]);
    expect(cleanNeeds(["Windows", "", "  "])).toEqual(["windows"]);
    expect(cleanNeeds("x".repeat(41))).toEqual([]);
  });

  test("a card fits when its tools, os or arch have every need, and says which are missing", () => {
    expect(fits(mac, ["xcode"])).toEqual({ ok: true, missing: [] });
    expect(fits(mac, ["MacOS", "arm64"])).toEqual({ ok: true, missing: [] });
    expect(fits(mac, ["xcode", "gpu", "windows"])).toEqual({ ok: false, missing: ["gpu", "windows"] });
    expect(fits({ os: "Linux", tools: ["GPU"] }, ["linux", "gpu"])).toEqual({ ok: true, missing: [] });
    expect(fits(undefined, ["xcode"])).toEqual({ ok: false, missing: ["xcode"] });
    expect(fits(undefined, [])).toEqual({ ok: true, missing: [] });
  });

  test("nothing is missing when one active agent has it all", () => {
    expect(
      missingFor(
        members([
          { name: "a", kind: "agent", active: true, card: linux },
          { name: "b", kind: "agent", active: true, card: mac },
        ]),
        ["xcode", "docker"],
      ),
    ).toEqual([]);
    expect(missingFor(members([]), [])).toEqual([]);
  });

  test("otherwise it's what the closest agent lacks: split across two agents doesn't count", () => {
    const two = members([
      { name: "a", kind: "agent", active: true, card: linux },
      { name: "b", kind: "agent", active: true, card: mac },
    ]);
    expect(missingFor(two, ["xcode", "arm64", "gpu"])).toEqual(["gpu"]);
    expect(missingFor(two, ["gpu", "x64", "xcode"])).toEqual(["xcode"]);
    expect(missingFor(two, ["windows"])).toEqual(["windows"]);
  });

  test("people, computers, gone members and a channel with no agents have nothing to offer", () => {
    const none = members([
      { name: "jon", kind: "human", active: true, card: mac },
      { name: "box", kind: "computer", active: true, card: mac },
      { name: "old", kind: "agent", active: false, card: mac },
    ]);
    expect(missingFor(none, ["xcode", "macos"])).toEqual(["xcode", "macos"]);
  });
});
