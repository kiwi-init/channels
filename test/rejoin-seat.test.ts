import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, updateConfig } from "../src/config.ts";
import { keyOf } from "../src/hold.ts";
import { processStart } from "../src/pid.ts";
import { hereAs, rejoinSeat, seatsAt, seatsFor, type Binding, type Listener } from "../src/seats.ts";

const DEAD = 2 ** 22 + 23457;
const NO_ENV = {};
let home = "";
let dir = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-rejoin-"));
  dir = join(home, "proj");
  mkdirSync(dir);
  process.env.KIWI_HOME = home;
  updateConfig((c) => {
    c.channels.ch = { roomId: "room", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-x" } as never;
    c.channels.other = { roomId: "room2", ownerPk: "o", ownerXpk: "x", epoch: 0, keys: {}, relay: "http://127.0.0.1:1", code: "mc2-y" } as never;
  });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
});

const seat = (b: Partial<Binding> & Pick<Binding, "as">): void => {
  updateConfig((c) => {
    c.bindings = { ...(c.bindings ?? {}), [dir]: [...seatsAt(c, dir), { alias: "ch", at: 1, seen: 1, ...b }] };
  });
};
const seatOf = (as: string): Binding | undefined => seatsAt(loadConfig(), dir).find((b) => b.as === as);
const started = processStart(process.pid) ?? "";
const NONE: readonly Listener[] = [];

describe("before the fix, a new agy or Codex session's hook never takes its seat back", () => {
  test("agy after /clear: the hook looks up with no process, the old session still holds the seat, so the block stays", () => {
    seat({ as: "nova", harness: "agy", session: "agy-before", pid: process.pid, started });
    const hook = hereAs("agy", { ANTIGRAVITY_CONVERSATION_ID: "agy-after" });
    expect(seatsFor(dir, { who: hook, env: NO_ENV })).toEqual([]);
    expect(seatOf("nova")?.session).toBe("agy-before");
  });

  test("Codex restarted: a seat with no process stays the old thread's for 12 hours, so its wake goes to the old thread", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", seen: Date.now() });
    expect(seatsFor(dir, { who: hereAs("codex", { CODEX_THREAD_ID: "thread-new" }), env: NO_ENV })).toEqual([]);
    expect(seatOf("sol")?.session).toBe("thread-old");
  });
});

describe("a new session that joins its own seat takes it back", () => {
  test("agy /clear in the same process: the join rebinds the seat to the new conversation", () => {
    seat({ as: "nova", harness: "agy", session: "agy-before", pid: process.pid, started, model: "gemini" });
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-after", pid: process.pid }, NONE, NO_ENV);
    expect(r).toMatchObject({ kind: "rebound", from: "agy-before", seat: { as: "nova", session: "agy-after", pid: process.pid, started } });
    expect(seatOf("nova")).toMatchObject({ session: "agy-after", pid: process.pid, started });
    expect(seatOf("nova")?.model).toBeUndefined();
    expect(loadConfig().took?.some((t) => t.as === "nova" && t.from === "agy-before" && t.to === "agy-after")).toBe(true);
  });

  test("Codex restarted: the old process is gone and nobody listens, so the new thread takes the seat and its wakes", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", pid: DEAD, started: "gone:1", harnessSession: "thread-old" });
    const r = rejoinSeat(dir, "ch", undefined, { harness: "codex", session: "thread-new", pid: process.pid }, NONE, NO_ENV);
    expect(r?.kind).toBe("rebound");
    expect(seatOf("sol")).toMatchObject({ session: "thread-new", pid: process.pid, started });
    expect(seatOf("sol")?.harnessSession).toBeUndefined();
  });

  test("a join from the session that already holds the seat changes nothing", () => {
    seat({ as: "nova", harness: "agy", session: "agy-now", pid: process.pid, started });
    const before = JSON.stringify(loadConfig().bindings);
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-now", pid: process.pid }, NONE, NO_ENV)?.kind).toBe("same");
    expect(JSON.stringify(loadConfig().bindings)).toBe(before);
  });

  test("with no name, only the folder's one seat of this harness is taken", () => {
    seat({ as: "nova", harness: "agy", session: "a1", pid: DEAD });
    seat({ as: "vega", harness: "agy", session: "a2", pid: DEAD });
    expect(rejoinSeat(dir, "ch", undefined, { harness: "agy", session: "a3" }, NONE, NO_ENV)).toBeNull();
    expect(rejoinSeat(dir, "ch", "vega", { harness: "agy", session: "a3" }, NONE, NO_ENV)?.kind).toBe("rebound");
    expect(seatOf("nova")?.session).toBe("a1");
  });
});

describe("an agent that kiwi up or a runner started keeps its own seat", () => {
  const UP = { KIWI_UP: "1", KIWI_SEAT_TOKEN: "t" };
  const upKey = keyOf("t");
  const after = { harness: "claude" as const, session: "after", pid: process.pid };

  test("after /clear or a restart the seat moves and keeps its launch key, so the next command finds it", () => {
    for (const old of [{ pid: process.pid, started }, { pid: process.pid }, { pid: DEAD, started: "gone:1" }]) {
      updateConfig((c) => void delete c.bindings);
      seat({ as: "nova", harness: "claude", session: "before", upKey, ...old });
      expect(rejoinSeat(dir, "ch", undefined, after, NONE, UP)?.kind).toBe("rebound");
      expect(seatOf("nova")).toMatchObject({ session: "after", upKey });
      expect(seatsFor(dir, { who: after, env: UP }).map((b) => b.as)).toEqual(["nova"]);
    }
  });

  test("a dead seat of another launch in a nearer folder is left alone, and only a join without a launch takes it", () => {
    const child = join(dir, "child");
    mkdirSync(child);
    const other: Binding = { alias: "ch", as: "sol", at: 1, seen: 1, harness: "claude", session: "gone", pid: DEAD, started: "gone:1", upKey: keyOf("other") };
    for (const session of ["before", "after"]) {
      updateConfig((c) => void (c.bindings = { [child]: [other] }));
      seat({ as: "nova", harness: "claude", session, upKey, pid: process.pid, started });
      const r = rejoinSeat(child, "ch", undefined, after, NONE, UP);
      expect(r?.kind).toBe(session === "after" ? "same" : "rebound");
      expect(rejoinSeat(child, "ch", "sol", after, NONE, UP)).toBeNull();
      expect(seatOf("nova")).toMatchObject({ session: "after", upKey });
      expect(seatsAt(loadConfig(), child)).toEqual([other]);
      expect(seatsFor(child, { who: after, env: UP }).map((b) => b.as)).toEqual(["nova"]);
    }
    updateConfig((c) => void delete c.bindings![dir]);
    expect(rejoinSeat(child, "ch", undefined, after, NONE, NO_ENV)).toMatchObject({ kind: "rebound", seat: { as: "sol" } });
  });

  test("a first claim leaves a seat that another session or launch took meanwhile, and keeps one its own session took", () => {
    const heard: Listener[] = [{ alias: "ch", as: "nova", harness: "claude", session: "after", pid: process.pid, cwd: dir }];
    for (const { env, live, record, taker, theirs } of [
      { env: UP, live: NONE, record: { upKey }, taker: "theirs", theirs: upKey },
      { env: UP, live: NONE, record: { upKey }, taker: "theirs", theirs: keyOf("other") },
      { env: UP, live: NONE, record: { upKey }, taker: "after", theirs: upKey },
      { env: NO_ENV, live: heard, record: {}, taker: "theirs", theirs: upKey },
      { env: NO_ENV, live: heard, record: {}, taker: "after", theirs: upKey },
    ]) {
      const claim = (meanwhile: () => void) => {
        updateConfig((c) => void delete c.bindings);
        seat({ as: "nova", harness: "claude", session: "before", pid: DEAD, started: "gone:1", ...record });
        let done = false;
        const who = {
          session: "after",
          pid: process.pid,
          get harness() {
            if (!done) {
              done = true;
              meanwhile();
            }
            return "claude" as const;
          },
        };
        return seatsFor(dir, { who, env, listeners: () => [...live] });
      };
      const took = { session: taker, upKey: theirs };
      const other = () => updateConfig((c) => void (c.bindings = { [dir]: seatsAt(c, dir).map((b) => ({ ...b, ...took })) }));
      expect(claim(other).map((b) => b.session)).toEqual(taker === "after" ? ["after"] : []);
      expect(seatOf("nova")).toMatchObject(took);
      expect(claim(() => {}).map((b) => b.session)).toEqual(["after"]);
      expect(seatOf("nova")?.session).toBe("after");
    }
  });

  test("two first commands of one session after /clear both find its seat", () => {
    seat({ as: "nova", harness: "claude", session: "before", pid: process.pid, started });
    const claim = (who: Parameters<typeof rejoinSeat>[3]) => seatsFor(dir, { who, env: NO_ENV, listeners: () => [] }).map((b) => b.session);
    const first: (string | undefined)[][] = [];
    const second = {
      ...after,
      get model() {
        if (!first.length) first.push(claim({ ...after, model: "opus" }));
        return "opus";
      },
    };
    expect(claim(second)).toEqual(["after"]);
    expect(first).toEqual([["after"]]);
    expect(seatOf("nova")?.session).toBe("after");
  });

  test("another agent inside that launch takes nothing while the first one runs", () => {
    seat({ as: "nova", harness: "claude", session: "before", upKey, pid: process.ppid, started: processStart(process.ppid) ?? "" });
    expect(rejoinSeat(dir, "ch", undefined, after, NONE, UP)?.kind).toBe("refused");
    expect(seatOf("nova")?.session).toBe("before");
  });

  test("a seat its own runner holds or its own loop runs stays as it is", () => {
    for (const { held, env } of [
      { held: { hold: { key: upKey, at: 1 } }, env: { KIWI_SEAT_TOKEN: "t" } },
      { held: { loop: true as const, session: "before", pid: process.pid }, env: { KIWI_LOOP: "1" } },
    ]) {
      updateConfig((c) => void delete c.bindings);
      seat({ as: "nova", harness: "claude", ...held });
      const before = JSON.stringify(loadConfig().bindings);
      expect(rejoinSeat(dir, "ch", "nova", after, NONE, env)?.kind).toBe("same");
      expect(JSON.stringify(loadConfig().bindings)).toBe(before);
    }
  });
});

describe("the takeover guard of spec #20477", () => {
  test("an unrelated session in another process, with the old session's listener live, takes nothing and is told why", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    const live: Listener[] = [{ alias: "ch", as: "nova", harness: "agy", session: "agy-old", pid: 4242 }];
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-intruder", pid: process.pid }, live, NO_ENV);
    expect(r?.kind).toBe("refused");
    expect(r?.kind === "refused" ? r.why : "").toContain("process 4242");
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a session whose old process still runs elsewhere takes nothing", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old", pid: process.ppid, started: processStart(process.ppid) ?? "" });
    const r = rejoinSeat(dir, "ch", "sol", { harness: "codex", session: "thread-new", pid: DEAD }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain(`process ${process.ppid} still runs`);
    expect(seatOf("sol")?.session).toBe("thread-old");
  });

  test("a session already seated in another channel takes nothing", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    seat({ alias: "other", as: "orbit", harness: "agy", session: "agy-new" });
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new" }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("already orbit in other");
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a session that takes another seat while the join runs gets no second one", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    const meanwhile: Listener = {
      as: "nobody",
      get alias() {
        if (!seatOf("vega")) seat({ as: "vega", harness: "agy", session: "agy-new" });
        return "ch";
      },
    };
    const r = rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new" }, [meanwhile], NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("changed while this join ran");
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a seat that recorded no process can't show its old session ended: the join says to use the channel's code", () => {
    seat({ as: "sol", harness: "codex", session: "thread-old" });
    const r = rejoinSeat(dir, "ch", "sol", { harness: "codex", session: "thread-new" }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("join once with the channel's code and --as sol");
    expect(seatOf("sol")?.session).toBe("thread-old");
  });

  test("a hook with no join moves nothing, even when the old process is gone", () => {
    seat({ as: "nova", harness: "agy", session: "agy-old", pid: DEAD });
    expect(seatsFor(dir, { who: hereAs("agy", { ANTIGRAVITY_CONVERSATION_ID: "agy-new" }), env: NO_ENV })).toEqual([]);
    expect(seatOf("nova")?.session).toBe("agy-old");
  });

  test("a seat of another harness is never taken by name", () => {
    seat({ as: "nova", harness: "claude", session: "c1", pid: DEAD });
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new" }, NONE, NO_ENV)).toBeNull();
    expect(seatOf("nova")?.session).toBe("c1");
  });
});

describe("a seat made before its harness was known is left to the upgrade (T23507)", () => {
  test("named, with its process gone: the join rebinds nothing", () => {
    seat({ as: "nova", session: "agy-old", pid: DEAD, started: "gone:1", model: "gemini" });
    const before = JSON.stringify(loadConfig().bindings);
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new", pid: process.pid }, NONE, NO_ENV)).toMatchObject({ kind: "legacy", seat: { as: "nova", session: "agy-old" } });
    expect(JSON.stringify(loadConfig().bindings)).toBe(before);
  });

  test("named, from the very process that made it: no harness is written here either", () => {
    seat({ as: "nova", session: "agy-old", pid: process.pid, started, tmux: { socket: "/old", pane: "%1" } });
    const before = JSON.stringify(loadConfig().bindings);
    expect(rejoinSeat(dir, "ch", "nova", { harness: "agy", session: "agy-new", pid: process.pid }, NONE, NO_ENV)?.kind).toBe("legacy");
    expect(JSON.stringify(loadConfig().bindings)).toBe(before);
  });

  test("named, with no process to show its old session ended: the refusal gives the exact code rejoin", () => {
    seat({ as: "sol", session: "thread-old" });
    const r = rejoinSeat(dir, "ch", "sol", { harness: "codex", session: "thread-new" }, NONE, NO_ENV);
    expect(r?.kind === "refused" ? r.why : "").toContain("kiwi join mc2-x --as sol");
    expect(seatOf("sol")).toEqual({ alias: "ch", as: "sol", session: "thread-old", at: 1, seen: 1 });
  });
});
