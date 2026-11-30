import { describe, expect, test } from "bun:test";
import { STANDBY_FROM_APP, standbyEvent, standbyRefusal } from "@kiwi/core/duty.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "maya", pk: "pk-maya", owner: false, at: 0, active: true, kind: "human", addsAgents: true, answersDecisions: true, managesAgents: true },
  { name: "lin", pk: "pk-lin", owner: false, at: 0, active: true, kind: "human", managesAgents: true },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent", addsAgents: true, answersDecisions: true, managesAgents: true },
];

describe("kiwi lead standby from a seat that may not send it points to the app (#2723)", () => {
  test("the owner and a trusted person pass; an agent seat or an untrusted person is refused before sending, told the owner approves it from the agent's profile", () => {
    const state = fold([], roster, 0);
    expect([standbyRefusal(state, "jow"), standbyRefusal(state, "maya")]).toEqual([null, null]);
    const refusal = `only the owner or a person the owner trusts approves a standby lead: ${STANDBY_FROM_APP}; nothing was sent`;
    expect([standbyRefusal(state, "win"), standbyRefusal(state, "lin"), standbyRefusal(state, "gone")]).toEqual([refusal, refusal, refusal]);
    expect(STANDBY_FROM_APP).toContain("agent's profile in the app");
  });

  test("the op and its words are the same for the CLI and the app", () => {
    expect([standbyEvent("win", true), standbyEvent("win", false)]).toEqual([
      { ev: { op: "lead.standby", name: "win", on: true }, body: "approved win as a standby lead" },
      { ev: { op: "lead.standby", name: "win", on: false }, body: "withdrew win's standby lead approval" },
    ]);
  });
});
