import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { readMarks } from "./home-state.ts";
import { daemonListeners, daemonSock } from "../src/daemon.ts";
import { hookOutput } from "../src/hooks.ts";
import { piExtensionSource } from "../src/hooks/install/pi.ts";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";
import { HOOK_CONTEXT_MAX } from "../src/hooks/answer.ts";
import { startRelay } from "../src/relay/bun.ts";
import { seatsAt } from "../src/seats.ts";

setDefaultTimeout(60_000);

const RUST = process.env["KIWI_PARITY_BIN"] ?? "";

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-ms-relay-"));
const claudeDir = mkdtempSync(join(tmpdir(), "kiwi-ms-claude-"));
const binDir = mkdtempSync(join(tmpdir(), "kiwi-ms-bin-"));
const made: string[] = [dataDir, claudeDir, binDir];
writeFileSync(
  join(binDir, "kiwi"),
  `#!/bin/sh\nexec ${kiwiCmd([])
    .map((a) => `'${a.replace(/'/g, `'\\''`)}'`)
    .join(" ")} "$@"\n`,
);
chmodSync(join(binDir, "kiwi"), 0o755);
let server: ReturnType<typeof startRelay> | undefined;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  server?.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-ms-${tag}-`));
  made.push(d);
  return d;
};

type Env = Record<string, string>;

function spawn(home: string, args: string[], env: Env = {}, cwd = home, stdin?: string) {
  return spawnOwned(kiwiCmd(args), {
    cwd,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_PROJECT_DIR: "", KIWI_MODEL: "test-model", ...env },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function run(home: string, args: string[], env: Env = {}, cwd = home, stdin?: string) {
  const p = spawn(home, args, env, cwd, stdin);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function ok(home: string, args: string[], env: Env = {}, cwd = home): Promise<string> {
  const r = await run(home, args, env, cwd);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

async function until(pred: () => boolean | Promise<boolean>, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await Bun.sleep(50);
  }
}

function readMark(home: string, channel: string, who: string, seq: number): boolean {
  const { cursor, seen } = readMarks(home, channel, who);
  return (Number(cursor) || 0) >= seq || seen.includes(seq);
}

const PERSON = { CLAUDECODE: "" };

async function joinAs(owner: string, joiner: string, code: string, name: string, env: Env, cwd = joiner, extra: string[] = []): Promise<string> {
  const p = spawn(joiner, ["join", code, "--as", name, "--timeout", "40s", ...extra], env, cwd);
  let listed = "";
  await until(async () => {
    listed = await ok(owner, ["--as", "boss", "requests"], PERSON);
    return /\d{3}-\d{3}/.test(listed);
  }, `${name}'s join request`);
  await ok(owner, ["--as", "boss", "approve", /(\d{3}-\d{3})/.exec(listed)![1]!, "--yes"], PERSON);
  const [code_, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (code_ !== 0) throw new Error(`join as ${name} exited ${code_}: ${err}`);
  return err;
}

function created(out: string): string {
  return /join code: (\S+)/.exec(out)![1]!;
}

const S = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "M", CLAUDE_PID: String(process.pid), AI_AGENT: "claude-code_2-1-296_agent" };

async function twoSeats() {
  const ownerA = scratch("own-a");
  const ownerB = scratch("own-b");
  const codeA = created(await ok(ownerA, ["create", "alpha", "--as", "boss"], PERSON));
  const codeB = created(await ok(ownerB, ["create", "beta", "--as", "boss"], PERSON));
  const h = scratch("agent");
  const first = await joinAs(ownerA, h, codeA, "planner", S);
  const second = await joinAs(ownerB, h, codeB, "reviewer", S, h, ["--also"]);
  return { ownerA, ownerB, h, codeB, joined: [first, second], input: JSON.stringify({ session_id: "M", cwd: h }) };
}

function seatsIn(h: string): string[] {
  const before = process.env.KIWI_HOME;
  process.env.KIWI_HOME = h;
  try {
    const cfg = loadConfig();
    return Object.keys(cfg.bindings ?? {})
      .flatMap((dir) => seatsAt(cfg, dir))
      .map((b) => `${b.as}:${b.alias}`)
      .sort();
  } finally {
    if (before === undefined) delete process.env.KIWI_HOME;
    else process.env.KIWI_HOME = before;
  }
}

async function slots(h: string): Promise<string[]> {
  return (await daemonListeners(daemonSock(h)).catch(() => [])).map((l) => `${l.kind}:${l.agent}`);
}

async function hookSlots(h: string): Promise<string[]> {
  return (await slots(h)).filter((s) => s.startsWith("hook:")).map((s) => s.slice("hook:".length));
}

describe("one Claude Code session that holds two seats", () => {
  test("its hooks serve both seats, and the bare CLI names both instead of picking one", async () => {
    const { ownerA, ownerB, h } = await twoSeats();
    const config = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as { bindings: Record<string, { as: string; session?: string }[]> };
    expect(
      Object.values(config.bindings)
        .flat()
        .map((b) => `${b.as}:${b.session}`)
        .sort(),
    ).toEqual(["planner:M", "reviewer:M"]);

    const input = JSON.stringify({ session_id: "M", cwd: h });
    const start = (await run(h, ["hook", "session-start"], S, h, input)).out;
    expect(start).toContain("planner");
    expect(start).toContain("reviewer");

    const listening = spawn(h, ["hook", "listen"], S, h, input);
    await until(async () => {
      const held = await hookSlots(h);
      return held.includes("planner") && held.includes("reviewer");
    }, "one listener holding both seats");
    expect((await run(h, ["hook", "listen"], S, h, input)).code).toBe(0);
    await ok(ownerB, ["send", "--to", "reviewer", "wake the second seat"], PERSON);
    expect(await listening.exited).toBe(2);
    const woke = await new Response(listening.stderr).text();
    expect(woke).toContain("boss → reviewer: wake the second seat");
    expect(woke).toContain("-c beta --as reviewer reply N");

    await ok(ownerA, ["send", "--to", "planner", "for the first seat"], PERSON);
    await ok(ownerB, ["send", "--to", "reviewer", "for the second seat"], PERSON);
    const stop = JSON.parse((await run(h, ["hook", "stop"], S, h, JSON.stringify({ session_id: "M", cwd: h, hook_event_name: "Stop" }))).out) as { decision: string; reason: string };
    expect(stop.decision).toBe("block");
    expect(stop.reason).toContain("for the first seat");
    expect(stop.reason).toContain("for the second seat");
    expect(stop.reason).toContain("-c alpha --as planner reply N");
    expect(stop.reason).toContain("-c beta --as reviewer reply N");
    expect(stop.reason).toContain("unread Kiwi Channels messages for you (alpha)");
    expect(stop.reason).toContain("unread Kiwi Channels messages for you (beta)");

    const bare = await run(h, ["listen", "--now"], S);
    expect(bare.code).toBe(1);
    expect(bare.err).toContain("this session is several agents here (planner in alpha, reviewer in beta)");
    await ok(ownerB, ["send", "--to", "reviewer", "read by name"], PERSON);
    expect(await ok(h, ["--as", "reviewer", "listen", "--now"], S)).toContain("read by name");
    await ok(ownerB, ["send", "--to", "reviewer", "read by channel"], PERSON);
    expect(await ok(h, ["-c", "beta", "listen", "--now"], S)).toContain("read by channel");
    const empty = await run(h, ["-c", "beta", "listen", "--now"], S);
    expect(empty.code).toBe(0);
    expect(empty.out).toBe("");
    expect(empty.err).toMatch(/nothing unread; `[^`]* -c beta --as reviewer log -n 10` shows what was already delivered/);
  });

  test("a session that holds neither seat, in a folder with seats in two channels, is told both channels and how to pick", async () => {
    const { h } = await twoSeats();
    const restarted = await run(h, ["log"], { ...S, CLAUDE_CODE_SESSION_ID: "N" });
    expect(restarted.code).toBe(1);
    expect(restarted.err).toContain("this folder has seats in alpha and beta (planner in alpha, reviewer in beta): pass -c ALIAS --as NAME to say which");
    expect(restarted.err).not.toContain("isn't bound to a channel");
  });

  test("joining a second channel from a folder that has a seat in another says which flags pick each seat, and binds both", async () => {
    const { h, joined } = await twoSeats();
    expect(joined[0]).not.toContain("this folder now has seats in");
    expect(joined[1]).toContain("kiwi: this folder now has seats in alpha and beta, so commands from it need -c beta --as reviewer (or -c alpha --as planner) to pick one\n");
    expect(seatsIn(h)).toEqual(["planner:alpha", "reviewer:beta"]);
  });

  test("rejoining a channel the folder already has a seat in says nothing about picking one", async () => {
    const { h, codeB } = await twoSeats();
    const rejoined = await run(h, ["join", codeB, "--as", "reviewer", "--timeout", "40s"], S);
    expect(rejoined.code).toBe(0);
    expect(rejoined.err).toContain('back in "beta" as reviewer');
    expect(rejoined.err).not.toContain("this folder now has seats in");
    expect(seatsIn(h)).toEqual(["planner:alpha", "reviewer:beta"]);
  });

  test("with a backlog on both seats, each hook's whole output stays inside Claude Code's inline limit", async () => {
    const { ownerA, ownerB, h, input } = await twoSeats();
    for (let i = 0; i < 5; i++) {
      await ok(ownerA, ["send", "--to", "planner", `alpha-backlog-${i} ${"a".repeat(1_500)}`], PERSON);
      await ok(ownerB, ["send", "--to", "reviewer", `beta-backlog-${i} ${"b".repeat(1_500)}`], PERSON);
    }
    const listening = spawn(h, ["hook", "listen"], S, h, input);
    expect(await listening.exited).toBe(2);
    const woke = await new Response(listening.stderr).text();
    expect(woke.trimEnd().length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX);
    expect(woke).toContain("alpha-backlog-0");
    expect(woke).toContain("beta-backlog-0");
    expect(woke).toContain("more unread: they come next");
    const started = await run(h, ["hook", "session-start"], S, h, JSON.stringify({ session_id: "M", cwd: h, source: "startup" }));
    expect({ code: started.code, err: started.err, empty: started.out === "" }).toEqual({ code: 0, err: "", empty: false });
    const start = JSON.parse(started.out) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(start.hookSpecificOutput.additionalContext.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX);
    expect(start.hookSpecificOutput.additionalContext).toContain("planner");
    expect(start.hookSpecificOutput.additionalContext).toContain("reviewer");
    expect(start.hookSpecificOutput.additionalContext).toContain("Unread messages for you (alpha):\n");
    expect(start.hookSpecificOutput.additionalContext).toContain("Unread messages for you (beta):\n");
    const prompt = (await run(h, ["hook", "prompt"], S, h, input)).out;
    expect(prompt.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX);
    expect(prompt).toContain("alpha-backlog-");
    expect(prompt).toContain("beta-backlog-");
    for (let i = 0; i < 5; i++) {
      await ok(ownerA, ["send", "--to", "planner", `alpha-late-${i} ${"a".repeat(1_500)}`], PERSON);
      await ok(ownerB, ["send", "--to", "reviewer", `beta-late-${i} ${"b".repeat(1_500)}`], PERSON);
    }
    const stop = JSON.parse((await run(h, ["hook", "stop"], S, h, JSON.stringify({ session_id: "M", cwd: h, hook_event_name: "Stop" }))).out) as { reason: string };
    expect(stop.reason.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX);
    expect(stop.reason).toContain("alpha-late-0");
    expect(stop.reason).toContain("beta-late-0");
  });

  test("replying to a message the session was shown picks its seat, with no flags", async () => {
    const { ownerA, ownerB, h, input } = await twoSeats();
    const sent = await ok(ownerB, ["send", "--to", "reviewer", "which seat am I"], PERSON);
    const seq = /#(\d+)/.exec(sent)![1]!;
    const before = await run(h, ["reply", seq, "from nobody yet"], S);
    expect(before.code).toBe(1);
    expect(before.err).toContain("this session is several agents here");
    expect((await run(h, ["hook", "prompt"], S, h, input)).out).toContain("which seat am I");
    await ok(h, ["reply", seq, "from the seat that heard it"], S);
    const log = await ok(ownerB, ["--as", "boss", "log"], PERSON);
    expect(log).toContain("reviewer");
    expect(log).toContain("from the seat that heard it");
    expect(await ok(ownerA, ["--as", "boss", "log"], PERSON)).not.toContain("from the seat that heard it");
  });

  test("replying from a folder bound to one seat goes to the channel the session heard the message in", async () => {
    const ownerA = scratch("own-a-heard");
    const ownerB = scratch("own-b-heard");
    const codeA = created(await ok(ownerA, ["create", "alpha", "--as", "boss"], PERSON));
    const codeB = created(await ok(ownerB, ["create", "beta", "--as", "boss"], PERSON));
    const h = scratch("agent-heard");
    const elsewhere = join(h, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    await joinAs(ownerA, h, codeA, "planner", S, elsewhere);
    await joinAs(ownerB, h, codeB, "reviewer", S);
    const sent = await ok(ownerA, ["send", "--to", "planner", "heard in alpha"], PERSON);
    const seq = /#(\d+)/.exec(sent)![1]!;
    expect((await run(h, ["hook", "prompt"], S, h, JSON.stringify({ session_id: "M", cwd: h }))).out).toContain("heard in alpha");
    await ok(h, ["reply", seq, "answered where it was heard"], S);
    expect(await ok(ownerA, ["--as", "boss", "log"], PERSON)).toContain("answered where it was heard");
    expect(await ok(ownerB, ["--as", "boss", "log"], PERSON)).not.toContain("answered where it was heard");
  });

  test("a seat whose relay hangs doesn't hold back the other seat's answer", async () => {
    const { ownerA, h, input } = await twoSeats();
    await run(h, ["hook", "session-start"], S, h, input);
    await ok(ownerA, ["send", "--to", "planner", "answered while the other seat hangs"], PERSON);
    const path = join(h, "config.json");
    const original = readFileSync(path, "utf8");
    const cfg = JSON.parse(original) as { channels: Record<string, { relay: string }> };
    const hanging = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: () => new Promise<Response>(() => {}) });
    cfg.channels.beta!.relay = hanging.url.origin;
    writeFileSync(path, JSON.stringify(cfg));
    try {
      const prompt = await run(h, ["hook", "prompt"], S, h, input);
      expect(prompt.out).toContain("answered while the other seat hangs");
    } finally {
      hanging.stop(true);
      writeFileSync(path, original);
    }
  });

  test("a closed channel leaves the other seat listening", async () => {
    const { ownerA, ownerB, h, input } = await twoSeats();
    await ok(ownerB, ["close", "--yes"], PERSON);
    const listening = spawn(h, ["hook", "listen"], S, h, input);
    await until(async () => (await hookSlots(h)).includes("planner"), "the healthy seat's slot");
    await ok(ownerA, ["send", "--to", "planner", "still heard"], PERSON);
    expect(await listening.exited).toBe(2);
    expect(await new Response(listening.stderr).text()).toContain("boss → planner: still heard");
  });

  test("a seat that can't open gives its slot back, so the next hook listens for it", async () => {
    const { ownerA, ownerB, h, input } = await twoSeats();
    const cfg = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as { channels: Record<string, { roomId: string }> };
    const key = join(h, "identities", cfg.channels.beta!.roomId, "reviewer.json");
    const saved = readFileSync(key, "utf8");
    rmSync(key);
    const first = spawn(h, ["hook", "listen"], S, h, input);
    await until(async () => {
      const held = await slots(h);
      return held.includes("listen:planner") && !held.some((s) => s.endsWith(":reviewer"));
    }, "the first hook listening for the healthy seat, after giving the broken one's slot back");
    writeFileSync(key, saved);
    const second = spawn(h, ["hook", "listen"], S, h, input);
    await until(async () => (await hookSlots(h)).includes("reviewer"), "the restored seat's slot");
    await ok(ownerB, ["send", "--to", "reviewer", "heard after the key came back"], PERSON);
    expect(await second.exited).toBe(2);
    expect(await new Response(second.stderr).text()).toContain("boss → reviewer: heard after the key came back");
    await ok(ownerA, ["send", "--to", "planner", "ends the first listener"], PERSON);
    expect(await first.exited).toBe(2);
  });
});

describe("a seat whose own `kiwi listen` takes its messages", () => {
  test("listen --now, finding nothing unread, says that listener runs and already took them (#1170)", async () => {
    const { ownerB, h } = await twoSeats();
    const tail = spawn(h, ["-c", "beta", "--as", "reviewer", "listen"], PERSON);
    let printed = "";
    void (async () => {
      for await (const chunk of tail.stdout) printed += new TextDecoder().decode(chunk);
    })();
    try {
      await until(async () => (await slots(h)).includes("listen:reviewer"), "the listener's slot");
      const sent = Number(/sent #(\d+)/.exec(await ok(ownerB, ["send", "--to", "reviewer", "taken by the listener"], PERSON))![1]);
      await until(() => printed.includes("taken by the listener"), "the listener printing the message");
      await until(() => readMark(h, "beta", "reviewer", sent), "the listener marking the message read, not only printing it");
      const now = await run(h, ["-c", "beta", "--as", "reviewer", "listen", "--now"], S);
      expect(now.code).toBe(0);
      expect(now.out).toBe("");
      expect(now.err).toContain("nothing unread: a Kiwi listener for reviewer is running (since");
      expect(now.err).toContain("marks each message read as it hands it on, so those won't show as unread here");
      expect(now.err).toMatch(/`[^`]* -c beta --as reviewer log -n 10` shows the latest/);
    } finally {
      tail.kill();
      await tail.exited;
    }
  });

  test("a hook listener, which marks nothing read, isn't taken for one, even when its session comes only from the hook's input", async () => {
    const { h, input } = await twoSeats();
    const hook = spawn(h, ["hook", "listen"], { ...S, CLAUDE_CODE_SESSION_ID: "" }, h, input);
    try {
      await until(async () => (await slots(h)).includes("hook:reviewer"), "the hook's slot");
      await until(async () => (await slots(h)).includes("listen:reviewer"), "the hook's listener");
      const now = await run(h, ["-c", "beta", "--as", "reviewer", "listen", "--now"], S);
      expect(now.code).toBe(0);
      expect(now.err).toMatch(/^nothing unread; `[^`]* -c beta --as reviewer log -n 10` shows what was already delivered/);
    } finally {
      hook.kill();
      await hook.exited;
    }
  });

  test("an agent its hooks wake can't start a listener that would take their place: listen reads, open-ended waits are refused, and join reads (#1539)", async () => {
    const { ownerB, h } = await twoSeats();
    await ok(ownerB, ["send", "--to", "reviewer", "read by a plain listen"], PERSON);
    const plain = await run(h, ["-c", "beta", "--as", "reviewer", "listen"], S);
    expect(plain.code).toBe(0);
    expect(plain.out).toContain("read by a plain listen");
    for (const args of [["listen", "--once"]]) {
      const refused = await run(h, ["-c", "beta", "--as", "reviewer", ...args], S);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("Kiwi already wakes you in this session (Claude Code's hooks), and a listener of yours would take its place.");
      expect(refused.err).toMatch(/Run `[^`]* -c beta --as reviewer join` to read what's waiting\./);
    }
    const bounded = await run(h, ["-c", "beta", "--as", "reviewer", "listen", "--once", "--timeout", "1s"], S);
    expect(bounded.code).toBe(2);
    expect(bounded.out).toContain("no messages yet");
    await ok(ownerB, ["send", "--to", "reviewer", "read by join"], PERSON);
    const joined = await run(h, ["-c", "beta", "--as", "reviewer", "join"], S);
    expect(joined.code).toBe(0);
    expect(joined.out).toContain("read by join");
    expect((await slots(h)).filter((s) => s === "listen:reviewer")).toEqual([]);
  });

  test("a `kiwi listen` beside the session's hook listener is still named", async () => {
    const { h, input } = await twoSeats();
    const hook = spawn(h, ["hook", "listen"], S, h, input);
    try {
      await until(async () => (await slots(h)).includes("hook:reviewer") && (await slots(h)).includes("listen:reviewer"), "the hook's listener");
      const tail = spawn(h, ["-c", "beta", "--as", "reviewer", "listen"], PERSON);
      try {
        await until(async () => (await slots(h)).filter((s) => s === "listen:reviewer").length === 2, "the hook's and the tail's listeners");
        const now = await run(h, ["-c", "beta", "--as", "reviewer", "listen", "--now"], S);
        expect(now.code).toBe(0);
        expect(now.err).toContain("nothing unread: a Kiwi listener for reviewer is running");
      } finally {
        tail.kill();
        await tail.exited;
      }
    } finally {
      hook.kill();
      await hook.exited;
    }
  });
});

describe("one Claude Code session that joined its second seat from another folder", () => {
  test("its hooks, run from the folder the session started in, serve both seats", async () => {
    const ownerA = scratch("own-a");
    const ownerB = scratch("own-b");
    const codeA = created(await ok(ownerA, ["create", "alpha", "--as", "boss"], PERSON));
    const codeB = created(await ok(ownerB, ["create", "beta", "--as", "boss"], PERSON));
    const h = scratch("agent");
    const project = scratch("project");
    const task = scratch("task");
    const S = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "X", CLAUDE_PID: String(process.pid), AI_AGENT: "claude-code_2-1-296_agent", CLAUDE_PROJECT_DIR: project };
    await joinAs(ownerA, h, codeA, "planner", S, project);
    await joinAs(ownerB, h, codeB, "reviewer", S, task);
    const config = JSON.parse(readFileSync(join(h, "config.json"), "utf8")) as { bindings: Record<string, { as: string; session?: string }> };
    expect([...new Set(Object.keys(config.bindings).map((d) => realpathSync(d)))].sort()).toEqual([realpathSync(project), realpathSync(task)].sort());

    const input = JSON.stringify({ session_id: "X", cwd: project });
    const start = (await run(h, ["hook", "session-start"], S, project, input)).out;
    expect(start).toContain("planner");
    expect(start).toContain("reviewer");

    const listening = spawn(h, ["hook", "listen"], S, project, input);
    await until(async () => {
      const held = (await daemonListeners(daemonSock(h)).catch(() => [])).filter((l) => l.kind === "hook").map((l) => l.agent);
      return held.includes("planner") && held.includes("reviewer");
    }, "one listener holding the seat from the other folder");
    await ok(ownerB, ["send", "--to", "reviewer", "wake the seat from the task folder"], PERSON);
    expect(await listening.exited).toBe(2);
    const woke = await new Response(listening.stderr).text();
    expect(woke).toContain("boss → reviewer: wake the seat from the task folder");
    expect(woke).toContain("-c beta --as reviewer reply N");

    await ok(ownerB, ["send", "--to", "reviewer", "still unread at stop"], PERSON);
    const stop = JSON.parse((await run(h, ["hook", "stop"], S, project, JSON.stringify({ session_id: "X", cwd: project, hook_event_name: "Stop" }))).out) as { decision: string; reason: string };
    expect(stop.decision).toBe("block");
    expect(stop.reason).toContain("still unread at stop");
    expect(stop.reason).toContain("-c beta --as reviewer reply N");

    const other = { ...S, CLAUDE_CODE_SESSION_ID: "Y" };
    await ok(ownerB, ["send", "--to", "reviewer", "not for another session"], PERSON);
    expect((await run(h, ["hook", "prompt"], other, project, JSON.stringify({ session_id: "Y", cwd: project }))).out).not.toContain("not for another session");
  });
});

describe.skipIf(!RUST)("a Pi whose extension the TypeScript command wrote, on the Rust command", () => {
  const older = (bin: string) => {
    const command = (hook: string) => `'${bin}' hook ${hook} # kiwi`;
    return piExtensionSource({ "session-start": command("session-start"), prompt: command("prompt"), stop: command("stop"), listen: command("listen") });
  };

  function piFolder() {
    const dir = scratch("pi-dir");
    mkdirSync(join(dir, "extensions"));
    const file = join(dir, "extensions", "kiwi.ts");
    writeFileSync(file, older("/home/someone/.kiwi/bin/kiwi"));
    return { dir, file };
  }

  const pi = (dir: string, session: string) => ({ CLAUDECODE: "", PI_CODING_AGENT: "true", KIWI_PI_DIR: dir, KIWI_PI_SESSION: session, KIWI_PI_PID: String(process.pid), [SOURCE_HOOKS_ENV]: "1" });

  test("is updated once, still woken before Pi starts again, and confirms its wakes from then on", async () => {
    const owner = scratch("own-pi");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"], PERSON));
    const h = scratch("agent-pi");
    const { dir, file } = piFolder();
    const before = readFileSync(file, "utf8");
    const env = pi(dir, "P");
    const hook = (event: string, landed?: string | null) => run(h, ["hook", event], env, h, JSON.stringify({ session_id: "P", cwd: h, hook_event_name: event, landed }));
    await joinAs(owner, h, code, "scout", { ...env, KIWI_NO_HOOKS: "1" });
    expect(readFileSync(file, "utf8")).toBe(before);

    await ok(owner, ["send", "--to", "scout", "the first one"], PERSON);
    const first = await hook("listen");
    expect([first.code, first.err]).toEqual([2, expect.stringContaining("the first one")]);
    const updated = readFileSync(file, "utf8");
    expect(updated).toContain("{ landed }");
    expect(updated).not.toContain("/home/someone/");

    await ok(owner, ["send", "--to", "scout", "the second one"], PERSON);
    const second = await hook("listen", null);
    expect([second.code, second.err]).toEqual([2, expect.stringContaining("the second one")]);
    expect(second.err).not.toContain("the first one");
    const again = await hook("listen", null);
    expect([again.code, again.err]).toEqual([2, expect.stringContaining("the second one")]);

    const token = again.out.trim();
    expect(token).not.toBe("");
    expect((await hook("prompt", token)).out).not.toContain("the second one");
    await ok(owner, ["send", "--to", "scout", "the third one"], PERSON);
    const third = await hook("listen", token);
    expect([third.code, third.err]).toEqual([2, expect.stringContaining("the third one")]);
    expect(third.err).not.toContain("the second one");
    expect(readFileSync(file, "utf8")).toBe(updated);
  });

  test.skipIf(!RUST || !existsSync(join(dirname(RUST), "..", "CACHEDIR.TAG")))("keeps it when that command runs from source", async () => {
    const h = scratch("agent-pi-source");
    const { dir, file } = piFolder();
    const before = readFileSync(file, "utf8");
    const listen = (env: Env) => run(h, ["hook", "listen"], env, h, JSON.stringify({ session_id: "Q", cwd: h, hook_event_name: "listen" }));
    expect((await listen({ ...pi(dir, "Q"), [SOURCE_HOOKS_ENV]: "" })).code).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect((await listen(pi(dir, "Q"))).code).toBe(0);
    expect(readFileSync(file, "utf8")).not.toBe(before);
  });
});

describe("a Claude Code session whose seat another session took (#1676)", () => {
  const lead = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "L", CLAUDE_PID: String(process.ppid), AI_AGENT: "claude-code_2-1-296_agent" };
  const taker = { ...lead, CLAUDE_CODE_SESSION_ID: "T", CLAUDE_PID: String(process.pid) };

  async function takenSeat() {
    const owner = scratch("own-taken");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"], PERSON));
    const h = scratch("agent-taken");
    await joinAs(owner, h, code, "lead", { ...lead, CLAUDE_PID: String(process.pid) });
    const sub = join(h, "web");
    mkdirSync(sub);
    expect((await run(h, ["hook", "prompt"], taker, sub, JSON.stringify({ session_id: "T", cwd: sub, hook_event_name: "UserPromptSubmit", prompt: "hi" }))).code).toBe(0);
    return { h, code };
  }

  test("its listener wakes it once to say so, with the command that takes the seat back", async () => {
    const { h, code } = await takenSeat();
    const input = JSON.stringify({ session_id: "L", cwd: h });
    const told = await run(h, ["hook", "listen"], lead, h, input);
    const at = realpathSync(h);
    expect(told.code).toBe(2);
    expect(told.err).toContain(`another session in \`${at}\` took your seat as lead in alpha`);
    expect(told.err).toContain(`join ${code} --as lead\` from \`${at}\``);
    expect((await run(h, ["hook", "listen"], lead, h, input)).code).toBe(0);
  });

  test("a listener that can't take its slot says why in the wake log instead of returning in silence", async () => {
    const owner = scratch("own-slot");
    const code = created(await ok(owner, ["create", "alpha", "--as", "boss"], PERSON));
    const h = scratch("agent-slot");
    await joinAs(owner, h, code, "lead", lead);
    mkdirSync(join(h, "listen-hooks"), { recursive: true });
    writeFileSync(join(h, "listen-hooks", "alpha.lead.L"), String(process.pid));
    expect((await run(h, ["hook", "listen"], lead, h, JSON.stringify({ session_id: "L", cwd: h }))).code).toBe(0);
    expect(readFileSync(join(h, "wake.log"), "utf8")).toContain(
      `\talpha\tlead\thooks\t0\tfailed\tthe hook listener didn't arm: the listen slot for lead in alpha is held by session L, listener pid ${process.pid}\t`,
    );
  });

  test("a prompt in its pane says so, and the session that took the seat hears nothing about it", async () => {
    const { h } = await takenSeat();
    expect((await run(h, ["hook", "prompt"], taker, h, JSON.stringify({ session_id: "T", cwd: h, hook_event_name: "UserPromptSubmit", prompt: "go" }))).out).not.toContain("took your seat");
    const prompt = (await run(h, ["hook", "prompt"], lead, h, JSON.stringify({ session_id: "L", cwd: h, hook_event_name: "UserPromptSubmit", prompt: "go" }))).out;
    expect(prompt).toContain("took your seat as lead in alpha");
    expect((await run(h, ["hook", "prompt"], lead, h, JSON.stringify({ session_id: "L", cwd: h, hook_event_name: "UserPromptSubmit", prompt: "again" }))).out).not.toContain("took your seat");
  });
});

test("answers from several seats make one hook answer of the same shape", () => {
  expect(hookOutput([])).toBeNull();
  expect(hookOutput([{ kind: "prompt", text: "a" }])).toBe("a");
  expect(
    hookOutput([
      { kind: "prompt", text: "a" },
      { kind: "prompt", text: "b" },
    ]),
  ).toBe("a\n\nb");
  expect(
    JSON.parse(
      hookOutput([
        { kind: "block", text: "a" },
        { kind: "block", text: "b" },
      ]) ?? "",
    ),
  ).toEqual({ decision: "block", reason: "a\n\nb" });
  expect(JSON.parse(hookOutput([{ kind: "start", text: "a" }]) ?? "")).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "a" } });
  expect(
    JSON.parse(
      hookOutput([
        { kind: "followup", text: "a" },
        { kind: "followup", text: "b" },
      ]) ?? "",
    ),
  ).toEqual({ followup_message: "a b" });
});
