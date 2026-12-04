import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { sessionFingerprint } from "@kiwi/core/session-print.ts";
import { loadConfig, updateConfig } from "../src/config.ts";
import { seatsAt, type Binding } from "../src/seats.ts";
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

test("tokenless join upgrades a legacy binding with matching session continuity and records its tmux pane (#2805)", async () => {
  const tmux = joinPath(shells, "tmux");
  const sock = joinPath(shells, "tmux-sock");
  writeFileSync(tmux, ["#!/bin/sh", 'case "$7" in', `  %4) echo "${process.pid}\t999\twork:0.0" ;;`, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });
  setSeat({ session: "thread-legacy" }, ["harness", "pid", "started", "plain", "tmux"]);
  const child = spawn(agent, ["join"], { ...codex("thread-legacy"), TMUX: `${sock},1,0`, TMUX_PANE: "%4", KIWI_TMUX: tmux });
  try {
    await until(async () => inAgent(() => mySeat()?.harness === "codex"), "legacy seat upgrade");
  } finally {
    child.kill();
    await child.exited;
  }
  expect(mySeat()).toMatchObject({
    harness: "codex",
    session: "thread-legacy",
    tmux: { socket: sock, pane: "%4", where: { server: "999", address: "work:0.0" } },
  });
});

test("tokenless join on a plain legacy binding without continuity leaves it intact and prints kiwi join <code> --as NAME (#2805)", async () => {
  setSeat({ plain: true }, ["harness", "session", "pid", "started", "tmux"]);
  const chanCode = inAgent(() => Object.values(loadConfig().channels)[0]?.code ?? "");
  expect(chanCode).toBeTruthy();

  const child = spawn(agent, ["join"], { ...NOT_CLAUDE, CODEX_THREAD_ID: "", KIWI_HARNESS: "mcode" });
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(code).not.toBe(0);
  expect(err).toContain(`kiwi join ${chanCode} --as ${me}`);
  expect(mySeat()).toMatchObject({ as: me, plain: true });
  expect(mySeat()?.harness).toBeUndefined();
  expect(mySeat()?.tmux).toBeUndefined();

  const named = await join({ ...NOT_CLAUDE, CODEX_THREAD_ID: "", KIWI_HARNESS: "deepcode" });
  expect(named.code).not.toBe(0);
  expect(named.err).toContain(`kiwi join ${chanCode} --as ${me}`);
  expect(mySeat()).toMatchObject({ as: me, plain: true });
  expect(mySeat()?.harness).toBeUndefined();
});
