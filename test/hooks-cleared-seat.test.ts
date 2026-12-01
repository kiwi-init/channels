import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { loadConfig, updateConfig } from "../src/config.ts";
import { daemonListeners, daemonListening, daemonSock } from "../src/daemon.ts";
import { seatsAt } from "../src/seats.ts";
import { hooksFixture } from "./hooks-fixture.ts";

setDefaultTimeout(90_000);

const fixture = hooksFixture({ prefix: "kiwi-cleared", sessionId: "before-clear", channel: "cleared", transport: { kind: "direct" } });
const { agent, owner, ok, until, spawn, session } = fixture;
let me = "";
const DEAD = 2 ** 22 + 23456;

const inAgent = <T>(f: () => T): T => {
  const was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = agent;
  try {
    return f();
  } finally {
    if (was === undefined) delete process.env.KIWI_HOME;
    else process.env.KIWI_HOME = was;
  }
};

const mySeat = () =>
  inAgent(() =>
    Object.keys(loadConfig().bindings ?? {})
      .flatMap((d) => seatsAt(loadConfig(), d))
      .find((b) => b.as === me),
  );

beforeAll(async () => {
  await fixture.start();
  me = fixture.me;
  await until(async () => (await daemonListening(daemonSock(agent)).catch(() => [])).some((s) => s.agent === me), "the daemon holding the seat");
  await ok(agent, ["hook", "prompt"], fixture.env, fixture.input);
});

afterAll(() => fixture.dispose());

test("after /clear, with dead seats of the same harness in the folder, the same process takes its seat back, hears what waited and wakes on what comes", async () => {
  const seat = mySeat();
  if (!seat) throw new Error("the agent has no seat");
  expect(seat.session).toBe("before-clear");
  inAgent(() =>
    updateConfig((c) => {
      const at = Object.keys(c.bindings ?? {}).find((d) => seatsAt(c, d).some((b) => b.as === me));
      if (!at) throw new Error("no folder holds the seat");
      c.bindings![at] = [
        ...seatsAt(c, at),
        { alias: seat.alias, as: "gone-1", harness: "claude", session: "g1", pid: DEAD },
        { alias: seat.alias, as: "gone-2", harness: "claude", session: "g2", pid: DEAD },
      ];
    }),
  );
  await ok(owner, ["send", "--to", me, "sent while the session was cleared"]);

  const cleared = session("after-clear");
  const input = JSON.stringify({ session_id: "after-clear", cwd: agent });
  expect(await ok(agent, ["hook", "prompt"], cleared, input)).toContain("sent while the session was cleared");
  expect(mySeat()).toMatchObject({ session: "after-clear", pid: process.pid });

  const listener = spawn(agent, ["hook", "listen"], cleared, input);
  await until(
    () =>
      daemonListeners(daemonSock(agent))
        .then((ls) => ls.some((l) => l.kind === "hook" && l.agent === me && l.session === "after-clear"))
        .catch(() => false),
    "the cleared session's listener",
  );
  await ok(owner, ["send", "--to", me, "sent after the clear"]);
  expect(await listener.exited).toBe(2);
  expect(await new Response(listener.stderr).text()).toContain("sent after the clear");
});
