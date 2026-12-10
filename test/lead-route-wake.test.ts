import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { hooksFixture } from "./hooks-fixture.ts";

setDefaultTimeout(240_000);

let shift = 0;
const fixture = hooksFixture({ prefix: "kiwi-lead-route", sessionId: "lead-session", channel: "route", transport: { kind: "direct" }, pollMs: 100, now: () => Date.now() + shift });
const { agent, owner, ok, until } = fixture;
let me = "";

type Logged = { seq: number; from?: string; ev?: { op?: string; task?: number; step?: number; mover?: string } };

async function log(): Promise<Logged[]> {
  return (await ok(owner, ["--as", "human", "log", "--json", "--all", "-n", "200"], { CLAUDECODE: "" }))
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Logged);
}

beforeAll(async () => {
  await fixture.start();
  me = fixture.me;
  await ok(owner, ["role", me, "lead"], { CLAUDECODE: "" });
  await ok(owner, ["quiet", "1"], { CLAUDECODE: "" });
});

afterAll(() => fixture.dispose());

test("a round open to anyone wakes the lead's Claude seat at step 1, even while no hook listener is held (spec #22555)", async () => {
  shift = -75_000;
  try {
    await ok(owner, ["--as", "human", "send", "please probe the route"], { CLAUDECODE: "" });
    const ask = (await log()).findLast((m) => m.from === "human" && !m.ev)?.seq;
    if (ask === undefined) throw new Error("the owner's ask isn't in the log");
    const added = /T(\d+)/.exec(await ok(agent, ["task", "add", "route probe", "--ask", String(ask), "--review", "any", "--start", "--force", "--then", "none"], fixture.env))?.[1];
    if (!added) throw new Error("no task was added");
    const id = Number(added);
    await ok(agent, ["task", "review", `T${id}`, "ready for anyone"], fixture.env);
    shift = 0;
    const stepOne = async () => (await log()).find((m) => m.ev?.op === "task.nudge" && m.ev.task === id && m.ev.step === 1);
    await until(async () => (await stepOne()) !== undefined, "the lead's step-1 nudge", 30_000);
    expect(await stepOne()).toMatchObject({ from: me, ev: { mover: "@lead", step: 1 } });
    expect(await fixture.hook("prompt")).toContain(`T${id} has been quiet`);
    const delivered = async () => (await log()).some((m) => m.from === me && m.ev?.op === "task.wake" && m.ev.task === id);
    await until(delivered, "the lead's wake reported delivered", 30_000);
  } finally {
    shift = 0;
  }
});
