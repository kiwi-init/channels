import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { sessionFingerprint } from "@kiwi/core/session-print.ts";
import { loadConfig, updateConfig } from "../src/config.ts";
import { seatsAt, type Binding } from "../src/seats.ts";
import { keyOf } from "../src/hold.ts";
import { processStart } from "../src/pid.ts";
import { hooksFixture } from "./hooks-fixture.ts";

setDefaultTimeout(90_000);

const fixture = hooksFixture({ prefix: "kiwi-rejoin", sessionId: "claude-first", channel: "rejoin", transport: { kind: "direct" } });
const { agent, owner, ok, until, spawn } = fixture;
let me = "";
const DEAD = 2 ** 22 + 23458;
const NOT_CLAUDE = { CLAUDECODE: "", CLAUDE_CODE_SESSION_ID: "", CLAUDE_PID: "", AI_AGENT: "" };
const agy = (id: string) => ({ ...NOT_CLAUDE, CODEX_THREAD_ID: "", ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: id });
const codex = (id: string) => ({ ...NOT_CLAUDE, ANTIGRAVITY_AGENT: "", ANTIGRAVITY_CONVERSATION_ID: "", CODEX_THREAD_ID: id });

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

const mySeat = (): Binding | undefined =>
  inAgent(() =>
    Object.keys(loadConfig().bindings ?? {})
      .flatMap((d) => seatsAt(loadConfig(), d))
      .find((b) => b.as === me),
  );

const setSeat = (fields: Partial<Binding>, drop: (keyof Binding)[] = []): void =>
  inAgent(() => {
    updateConfig((c) => {
      const at = Object.keys(c.bindings ?? {}).find((d) => seatsAt(c, d).some((b) => b.as === me));
      if (!at) throw new Error("no folder holds the seat");
      c.bindings![at] = seatsAt(c, at).map((b) => {
        if (b.as !== me) return b;
        const next: Binding = { ...b, ...fields };
        for (const k of drop) delete next[k];
        return next;
      });
    });
  });

const roomId = (): string => inAgent(() => Object.values(loadConfig().channels)[0]?.roomId ?? "");

async function cardsFromMe(): Promise<string[]> {
  return (await ok(owner, ["--as", "human", "log", "--json", "--all", "-n", "200"], { CLAUDECODE: "" }))
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as { from?: string; ev?: { op?: string; session?: string } })
    .filter((m) => m.from === me && m.ev?.op === "card" && typeof m.ev.session === "string")
    .map((m) => m.ev!.session!);
}

const shells = mkdtempSync(joinPath(tmpdir(), "kiwi-rejoin-agy-"));
const agyShell = joinPath(shells, "agy");
symlinkSync("/bin/sh", agyShell);
const UNDER_AGY = [agyShell, "-c", 'timeout 6 "$@"; exit 0', "agy"];

async function join(env: Record<string, string>, under: readonly string[] = []): Promise<{ code: number; err: string }> {
  const child = spawn(agent, ["--as", me, "join"], env, undefined, under);
  const timer = setTimeout(() => child.kill(), 15_000);
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  return { code, err };
}

beforeAll(async () => {
  await fixture.start();
  me = fixture.me;
});

afterAll(async () => {
  await fixture.dispose();
  rmSync(shells, { recursive: true, force: true });
});

test("a new agy session that joins its seat rebinds it and posts its new session print, so a verdict block lifts", async () => {
  setSeat({ harness: "agy", session: "agy-before", pid: DEAD, started: "gone:1" });
  const { err } = await join(agy("agy-after"), UNDER_AGY);
  expect(err).toContain(`${me} in rejoin is this session's now (it was agy-before's)`);
  expect(mySeat()).toMatchObject({ harness: "agy", session: "agy-after" });
  const print = await sessionFingerprint(roomId(), "agy-after");
  await until(async () => (await cardsFromMe()).includes(print), "the card with the new session print");

  const cards = (await cardsFromMe()).length;
  const again = await join(agy("agy-after"), UNDER_AGY);
  expect(again.err).not.toContain("is this session's now");
  expect(mySeat()?.session).toBe("agy-after");
  expect((await cardsFromMe()).length).toBe(cards);
});

test("a restarted Codex seat joins from its new thread, so wakes go to that thread and its print is posted", async () => {
  setSeat({ harness: "codex", session: "thread-old", pid: DEAD, started: "gone:1", harnessSession: "thread-old" }, ["model"]);
  const { err } = await join(codex("thread-new"));
  expect(err).toContain(`${me} in rejoin is this session's now (it was thread-old's)`);
  expect(mySeat()).toMatchObject({ harness: "codex", session: "thread-new" });
  expect(mySeat()?.harnessSession).toBeUndefined();
  const print = await sessionFingerprint(roomId(), "thread-new");
  await until(async () => (await cardsFromMe()).includes(print), "the card with the new thread's print");
});

test("a Codex seat that recorded no process is refused, and told to join once with the channel's code", async () => {
  setSeat({ harness: "codex", session: "thread-older" }, ["pid", "started"]);
  const { code, err } = await join(codex("thread-newest"));
  expect(code).not.toBe(0);
  expect(err).toContain("join once with the channel's code");
  expect(mySeat()?.session).toBe("thread-older");
});

test("a seat whose key is gone from this machine is refused, and nothing says it moved", async () => {
  setSeat({ harness: "codex", session: "thread-old", pid: DEAD, started: "gone:1" });
  const keys = joinPath(agent, "identities");
  renameSync(keys, `${keys}-away`);
  try {
    const { code, err } = await join(codex("thread-keyless"));
    expect(code).not.toBe(0);
    expect(err).toContain(`${me} has no key in "rejoin" on this machine`);
    expect(err).not.toContain("is this session's now");
  } finally {
    renameSync(`${keys}-away`, keys);
  }
});

const claude = (id: string, more: Record<string, string>) => ({
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: id,
  CLAUDE_PID: String(process.pid),
  AI_AGENT: "claude-code_2-1-296_agent",
  CODEX_THREAD_ID: "",
  ANTIGRAVITY_AGENT: "",
  ANTIGRAVITY_CONVERSATION_ID: "",
  ...more,
});
const RECORDED: (keyof Binding)[] = ["session", "pid", "started", "upKey", "hold", "loop", "runner", "model", "harnessSession"];
const here = { pid: process.pid, started: processStart(process.pid) ?? "" };
const gone = { pid: DEAD, started: "gone:1" };
const upKey = keyOf("launch-token");
const hold = { key: upKey, at: 1, holder: here };
const ended = { fresh: { session: "now", ...here }, "after /clear": { session: "before", ...here }, "after a restart": { session: "before", ...gone } };
const whens = ["fresh", "after /clear", "after a restart"] as const;

const starters = [
  {
    by: "the app",
    env: () => ({ KIWI_SEAT_TOKEN: "launch-token", KIWI_CHANNEL: "rejoin", KIWI_AS: me }),
    seat: () => ({ hold, runner: true as const }),
    after: () => ({ hold, runner: true }),
  },
  {
    by: "kiwi up",
    env: () => ({ KIWI_SEAT_TOKEN: "launch-token", KIWI_UP: "1" }),
    seat: (when: keyof typeof ended) => ({ upKey, ...ended[when] }),
    after: () => ({ session: "now", upKey }),
  },
  {
    by: "a headless runner",
    env: () => ({ KIWI_LOOP: "1", KIWI_CHANNEL: "rejoin", KIWI_AS: me }),
    seat: (when: keyof typeof ended) => ({ loop: true as const, session: ended[when].session, pid: ended[when].pid }),
    after: () => ({ loop: true }),
  },
];

test.each(starters.flatMap((s) => whens.flatMap((when) => [[], ["-c", "rejoin"]].map((flags) => [s.by, when, flags.join(" ") || "no channel", s, flags] as const))))(
  "an agent started by %s joins %s with %s, and its next command works",
  async (_by, when, _flags, starter, flags) => {
    setSeat({}, RECORDED);
    setSeat({ harness: "claude", ...starter.seat(when) });
    const env = claude("now", starter.env());
    await ok(agent, [...flags, "join"], env);
    expect(mySeat()).toMatchObject(starter.after());
    await ok(agent, [...flags, "send", `here ${when}`], env);
    expect(mySeat()).toMatchObject(starter.after());
  },
);

test.each([
  ["after /clear, before a hook saw it", "before"],
  ["already in its seat", "now"],
])("kiwi up in a parent folder, %s: a join from a child folder leaves another launch's dead seat there alone", async (_when, session) => {
  const child = joinPath(agent, "child");
  mkdirSync(child, { recursive: true });
  const ids = joinPath(agent, "identities", roomId());
  const mine = JSON.parse(readFileSync(joinPath(ids, `${me}.json`), "utf8")) as Record<string, unknown>;
  writeFileSync(joinPath(ids, "ash.json"), JSON.stringify({ ...mine, name: "ash" }), { mode: 0o600 });
  const other: Binding = { alias: "rejoin", as: "ash", at: 1, seen: 1, harness: "claude", session: "ash-before", ...gone, upKey: keyOf("other-launch") };
  setSeat({}, RECORDED);
  setSeat({ harness: "claude", session, ...here, upKey });
  inAgent(() => updateConfig((c) => void (c.bindings![child] = [other])));
  const env = claude("now", { KIWI_SEAT_TOKEN: "launch-token", KIWI_UP: "1" });
  const inChild = ["/bin/sh", "-c", 'cd child && exec "$@"', "sh"];
  const run = async (args: string[]): Promise<{ code: number; err: string }> => {
    const p = spawn(agent, args, env, undefined, inChild);
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    return { code, err };
  };
  try {
    expect(await run(["join"])).toMatchObject({ code: 0 });
    expect(mySeat()).toMatchObject({ session: "now", upKey });
    expect(await run(["send", `from the child, ${session}`])).toMatchObject({ code: 0 });
    const log = await ok(owner, ["--as", "human", "log", "--json", "--all", "-n", "50"], { CLAUDECODE: "" });
    const sent = log.split("\n").find((l) => l.includes(`from the child, ${session}`)) ?? "{}";
    expect(JSON.parse(sent)).toMatchObject({ from: me });
    expect(inAgent(() => seatsAt(loadConfig(), child))).toEqual([other]);
  } finally {
    inAgent(() => updateConfig((c) => void delete c.bindings![child]));
    rmSync(joinPath(ids, "ash.json"), { force: true });
  }
});
