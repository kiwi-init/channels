import { describe, expect, test } from "bun:test";
import type { ChannelState } from "@kiwi/core/state.ts";
import { settingsSync } from "./settings-sync.ts";

const state: Pick<ChannelState, "repos" | "charter" | "rooms" | "head"> = {
  repos: ["kiwi-init/channels"],
  charter: { text: "Ship the app", by: "tia", at: 0 },
  rooms: new Map([["design", { id: "design", name: "design", createdBy: "tia", at: 0 }]]),
  head: 12,
};

describe("the owner's app copies a trusted person's setup to the relay (T632)", () => {
  test("what the log says differs from the relay's copy: it sends the log's, as of the head", () => {
    expect(settingsSync(state, { charter: { text: "old", since: 3 }, hold: null, repos: { list: [], since: 3 } }, { list: [], since: 3 })).toEqual({
      repos: { list: ["kiwi-init/channels"], since: 12 },
      charter: { text: "Ship the app", since: 12 },
      rooms: { list: [{ id: "design", name: "design" }], since: 12 },
    });
  });

  test("nothing the relay already has, so the owner's own changes aren't sent twice", () => {
    expect(
      settingsSync(state, { charter: { text: "Ship the app", since: 8 }, hold: null, repos: { list: ["kiwi-init/channels"], since: 7 } }, { list: [{ id: "design", name: "design" }], since: 9 }),
    ).toEqual({});
    expect(settingsSync({ repos: [], charter: null, rooms: new Map(), head: 0 }, null, null)).toEqual({});
  });

  test("a relay with no copy yet gets one as soon as the log has something", () => {
    expect(Object.keys(settingsSync({ ...state, charter: null, rooms: new Map() }, null, null))).toEqual(["repos"]);
  });

  test("a private room never goes to the relay's copy: its name and who's in it stay with its members (T681)", () => {
    const rooms = new Map([
      ["design", { id: "design", name: "design", createdBy: "tia", at: 0 }],
      ["r-secret", { id: "r-secret", name: "launch-plan", createdBy: "tia", at: 0, members: [{ name: "tia", pk: "pk-tia" }] }],
    ]);
    expect(settingsSync({ ...state, rooms }, null, null).rooms?.list).toEqual([{ id: "design", name: "design" }]);
    expect(settingsSync({ ...state, rooms }, null, { list: [{ id: "design", name: "design" }], since: 3 }).rooms).toBeUndefined();
  });

  test("a spec's room stays out of the copy: every app opens it from the spec, and an older one would take it for a plain room", () => {
    const rooms = new Map([...state.rooms, ["spec:4", { id: "spec:4", name: "export-csv", createdBy: "tia", at: 0, spec: 4 }]]);
    expect(settingsSync({ ...state, rooms }, null, null).rooms).toEqual({ list: [{ id: "design", name: "design" }], since: 12 });
  });
});
