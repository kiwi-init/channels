import { describe, expect, test } from "bun:test";

import { chooseThread, leadsTaskOf, wentTo } from "@kiwi/core/state/places.ts";
import type { ChannelState } from "../packages/core/src/state/types.ts";

type Board = Pick<ChannelState, "tasks" | "lead" | "members" | "mainLeadOnly">;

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
    // Filing sends into tasks' threads is the v2 layout, which the v2 app turns on with the main-chat switch.
    mainLeadOnly: true,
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
    expect(chooseThread(b, "coder-2", { body: "@coder look at T37" })).toEqual({ task: 62, doing: 62 });
    expect(wentTo({ task: 37, briefs: 37 })).toBe(" in T37's thread (it's about T37; --to '#general' for the main conversation)");
  });
});

describe("agents talk about the work inside its spec, not by DM", () => {
  test("an agent's DM to the lead goes to the task it's doing, addressed to the lead", () => {
    const c = chooseThread(b, "coder", { dm: "coordinator", body: "done with the slice" });
    expect(c).toEqual({ task: 37, to: ["coordinator"], undm: true });
    expect(wentTo(c as Exclude<typeof c, string>)).toContain("inside its spec");
  });

  test("the lead's DM to an agent goes to that agent's task", () => {
    expect(chooseThread(b, "coordinator", { dm: "coder-2", body: "rebase first" })).toEqual({ task: 62, to: ["coder-2"], undm: true });
  });

  test("a DM with a person, or with no task to hold it, stays direct", () => {
    expect(chooseThread(b, "coder", { dm: "jow", body: "a question" })).toEqual({ to: ["jow"], dm: true });
    expect(chooseThread(b, "jow", { dm: "coder", body: "hi" })).toEqual({ to: ["coder"], dm: true });
    expect(chooseThread(board([]), "coder", { dm: "coder-2", body: "hi" })).toEqual({ to: ["coder-2"], dm: true });
  });
});

describe("a v1 channel routes the way it always did", () => {
  const v1 = { ...b, mainLeadOnly: false };

  test("the lead's word to an agent stays in the main conversation, and DMs between agents stay DMs", () => {
    expect(chooseThread(v1, "coordinator", { body: "@coder keep T37" })).toEqual({});
    expect(chooseThread(v1, "coordinator", { dm: "coder-2", body: "rebase first" })).toEqual({ to: ["coder-2"], dm: true });
    expect(chooseThread(v1, "coder", { dm: "coordinator", body: "done with the slice" })).toEqual({ to: ["coordinator"], dm: true });
  });

  test("an agent doing one task still talks in its thread, as before", () => {
    expect(chooseThread(v1, "coder-2", { body: "@coder look at T37" })).toEqual({ task: 62, doing: 62 });
  });
});
