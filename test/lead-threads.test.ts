import { describe, expect, test } from "bun:test";

import { chooseThread, leadsTaskOf, notDirect, wentTo } from "@kiwi/core/state/places.ts";
import type { ChannelState } from "../packages/core/src/state/types.ts";

type Board = Pick<ChannelState, "tasks" | "lead" | "members">;

function board(tasks: [number, string, string][]): Board {
  const members = new Map(
    [
      ["jow", "human"],
      ["coordinator", "agent"],
      ["coder", "agent"],
      ["coder-2", "agent"],
    ].map(([name, kind]) => [name, { name, kind }]),
  );
  return {
    lead: "coordinator",
    members: members as unknown as Board["members"],
    tasks: new Map(tasks.map(([id, owner, state]) => [id, { id, owner, state }])) as unknown as Board["tasks"],
  };
}

const b = board([
  [37, "coder", "doing"],
  [62, "coder-2", "doing"],
  [96, "coder-2", "todo"],
  [42, "coder", "done"],
]);

describe("what the lead says to an agent about its task goes in the task's thread, not the main conversation", () => {
  test("a brief that names the agent's task goes to that task", () => {
    expect(leadsTaskOf(b, "@coder Slices follow the tasks: you keep T37 (#2473–#2520).")).toBe(37);
    expect(leadsTaskOf(b, "@coder-2 Your queue: T62 → T96 → T98.")).toBe(62);
  });

  test("a done task named first gives way to the next open one", () => {
    expect(leadsTaskOf(b, "@coder Thanks for T42, close it. Next: T37.")).toBe(37);
  });

  test("a brief naming no task goes to the one the agent is doing", () => {
    expect(leadsTaskOf(b, "@coder-2 Read every PR merged since Monday and DM me the list.")).toBe(62);
  });

  test("words to a person, several agents with nothing named, or nobody at all stay in the main conversation", () => {
    expect(leadsTaskOf(b, "@jow T37 is done, the list is in #2625.")).toBeUndefined();
    expect(leadsTaskOf(b, "@coder @coder-2 stop and wait for me.")).toBeUndefined();
    expect(leadsTaskOf(b, "T37 landed.")).toBeUndefined();
    expect(leadsTaskOf(b, "@coder see PR #37")).toBe(37);
  });

  test("only the lead's messages move this way; --main, a reply or a named place still win", () => {
    expect(chooseThread(b, "coordinator", { body: "@coder keep T37" })).toEqual({ task: 37, briefs: 37 });
    expect(chooseThread(b, "coordinator", { body: "@coder keep T37", main: true })).toEqual({});
    expect(chooseThread(b, "coordinator", { body: "@coder keep T37", reply: true })).toEqual({});
    expect(chooseThread(b, "coordinator", { body: "@coder keep T37", task: 62 })).toEqual({ task: 62 });
    expect(chooseThread(b, "coder-2", { body: "@coder look at this" })).toEqual({ task: 62, doing: 62 });
    expect(wentTo({ task: 37, briefs: 37 })).toBe(" in T37's thread (it's about T37; --to '#general' for the main conversation)");
  });
});

describe("agents talk about the work in its task's thread, not by DM", () => {
  test("an agent's DM to the lead goes to the task it's doing, addressed to the lead", () => {
    const c = chooseThread(b, "coder", { dm: "coordinator", body: "done with the slice" });
    expect(c).toEqual({ task: 37, to: ["coordinator"], undm: true });
    expect(wentTo(c as Exclude<typeof c, string>)).toContain("in its task's thread");
  });

  test("the lead's DM to an agent goes to that agent's task", () => {
    expect(chooseThread(b, "coordinator", { dm: "coder-2", body: "rebase first" })).toEqual({ task: 62, to: ["coder-2"], undm: true });
  });

  test("a message naming another open task stays out of the thread of the one its sender is doing (#3480)", () => {
    const send = (body: string) => chooseThread(b, "coder-2", { body });
    expect(send("@coder look at T37")).toEqual({ task: 37, briefs: 37 });
    expect(send("T62 waits for T37")).toEqual({ task: 62, doing: 62 });
    expect(send("like in T42")).toEqual({ task: 62, doing: 62 });
    expect(send("see #37 and XT37")).toEqual({ task: 62, doing: 62 });
    const to = (body: string) => chooseThread(b, "coder-2", { dm: "coordinator", body });
    expect(to("T37 looks stuck")).toEqual({ task: 37, to: ["coordinator"], undm: true });
    expect(to("T62 waits for T37")).toEqual({ task: 62, to: ["coordinator"], undm: true });
  });

  test("an explicit direct message stays direct, and names the thread it could go to (#3480)", () => {
    const direct = (me: string, dm: string, body: string) => {
      const c = chooseThread(b, me, { dm, direct: true, body });
      if (typeof c === "string") throw new Error(c);
      return c;
    };
    const c = direct("coder", "coordinator", "done with the slice");
    expect(c).toEqual({ to: ["coordinator"], dm: true, about: 37 });
    expect(wentTo(c)).toBe(" to coordinator (direct; to say it in T37's thread: --to T37)");
    expect(direct("coordinator", "coder-2", "rebase first")).toEqual({ to: ["coder-2"], dm: true, about: 62 });
    expect(wentTo(direct("coder", "jow", "a question"))).toBe(" to jow (direct)");
  });

  test("the last check: a message asked to be direct goes to that member's direct thread, or it's refused (#3480)", () => {
    const seats = [...b.members.values()].map((m) => ({ ...m, pk: m.name.padEnd(43, "x"), active: true }));
    const device = (name: string) => ({ ...seats[0]!, name, pk: name.padEnd(43, "x"), sponsor: { user: "u1", name: "Ada", handle: "ada" } });
    const at = { rooms: new Map(), roomOf: new Map(), placeOf: new Map(), members: new Map([...seats, device("ada"), device("ada-phone")].map((m) => [m.name, m])) };
    const one = notDirect.bind(null, at, "coder", "coder-2");
    expect(one({ to: ["coder-2"], dm: true })).toBeNull();
    expect(one({ to: ["coder-2"] })).toContain("wouldn't go to your direct thread with coder-2");
    expect(one({ to: ["coder-2"], dm: true, task: 37 })).toContain("wouldn't go to your direct thread with coder-2");
    expect(one({ to: ["coder-2"], dm: true, room: "r1" })).toContain("wouldn't go to your direct thread with coder-2");
    expect(one({ to: ["coder-2", "jow"], dm: true })).toContain("wouldn't go to your direct thread with coder-2");
    expect(one({ dm: true })).toContain("wouldn't go to your direct thread with coder-2");
    expect(one({ to: ["coder-2"], dm: true, re: [99999] })).toContain("isn't known here");
    expect(notDirect(at, "coder", "nobody", { to: ["nobody"], dm: true })).toContain("exactly one other member");
    expect(notDirect(at, "coder", "coder", { to: ["coder"], dm: true })).toContain("exactly one other member");
    expect(notDirect(at, "ada", "ada-phone", { to: ["ada-phone"], dm: true })).toContain("the same person");
  });

  test("a DM with a person, or with no task to hold it, stays direct", () => {
    expect(chooseThread(b, "coder", { dm: "jow", body: "a question" })).toEqual({ to: ["jow"], dm: true });
    expect(chooseThread(b, "jow", { dm: "coder", body: "hi" })).toEqual({ to: ["coder"], dm: true });
    expect(chooseThread(board([]), "coder", { dm: "coder-2", body: "hi" })).toEqual({ to: ["coder-2"], dm: true });
  });
});
