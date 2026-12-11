import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(120_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

const SPEC = ["# Export the board as CSV", "", "## Done when", "- [ ] Maya opens it in Numbers"].join("\n");

describe("an approved spec becomes a room, end to end", () => {
  test("the owner approves a spec, and the coordinator's answer about it lands in the spec's room without naming it on the wire", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "ack" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const ch = env.owner.ownerCh;
    // Spec rooms are the v2 layout: the v2 app turns this on for the channels it starts.
    await ch.send("", { ev: { op: "main.lead.set", on: true } });
    const ask = await ch.send("can we get the board out as a spreadsheet?", { kind: "msg" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "replied" && e.code === 0), "coordinator answers the ask");
    const set = await ch.send("", { ev: { op: "spec.set", ask, text: SPEC } });
    const approved = await ch.send("", { ev: { op: "spec.approve", ask, v: set } });
    await env.until(async () => (await ch.history(0)).messages.some((m) => m.from === coord.handle && m.body.includes(`ack #${approved}`)), "coordinator reads the approval");
    const said = await ch.send("flat columns only, please", { kind: "msg", re: [ask], to: [coord.handle] });
    const answer = await env.until(async () => {
      const { messages } = await ch.history(0);
      return messages.find((m) => m.from === coord.handle && m.body.includes(`ack #${said}`));
    }, "coordinator answers in the spec's room");

    const { messages } = await ch.history(0);
    const roster = (await ch.members()) as unknown as Roster;
    const state = fold(messages, roster, Date.now());
    expect(state.specs.get(ask)?.room).toBe(`spec:${ask}`);
    expect(state.rooms.get(`spec:${ask}`)?.name).toBe("export-the-board-as-csv");
    expect(state.roomOf.get(said)).toBe(`spec:${ask}`);
    expect(state.roomOf.get(answer.seq)).toBe(`spec:${ask}`);
    expect(messages.every((m) => m.room === undefined)).toBe(true);
  });
});
