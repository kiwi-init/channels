import { ownTmuxBin } from "./own-tmux-bin.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { OwnTmux } from "../src/own-tmux/server.ts";
import { agentVerb, isAgentVerb, seatCommand, type AgentDeps } from "../src/own-tmux/verbs.ts";
import { placedLauncher, type Launcher } from "../src/up/launch.ts";
import { stopTree } from "../src/stop-tree.ts";
import { pickAgent } from "../src/cli/commands/new.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import type { OwnAgent } from "../src/own-tmux/agents.ts";

const tmux = ownTmuxBin();

setDefaultTimeout(30_000);

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

test("the agent verbs are named, and nothing else is one", () => {
  for (const v of ["agent-seat", "agent-new", "agent-stop", "agent-restart", "agent-close", "agents"]) expect(isAgentVerb(v)).toBe(true);
  expect(isAgentVerb("launch")).toBe(false);
});

test("with no tmux on the computer, there are no agents, and starting one says why", async () => {
  const d: AgentDeps = { own: null, home: "/nowhere", config: () => ({ channels: {} }) as unknown as Config, kiwi: () => ["kiwi"] };
  expect(await agentVerb("agents", {}, d)).toEqual({ agents: [] });
  await expect(agentVerb("agent-new", { harness: "claude", dir: "/", line: "kiwi join x" }, d)).rejects.toThrow(/no tmux/);
  await expect(agentVerb("agent-stop", { pane: "%1" }, d)).rejects.toThrow(/no tmux/);
});

describe.skipIf(!tmux)("the agent verbs on Kiwi's own tmux", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-av-"));
  const dir = realpathSync(mkdtempSync(join(home, "work-")));
  const own = new OwnTmux(home, tmux!, { vt: null, reattachMs: 50 });
  const started: { harness: string; line: string }[] = [];
  const d: AgentDeps = {
    own,
    home,
    config: () => ({ channels: {}, bindings: {} }) as unknown as Config,
    kiwi: () => ["kiwi"],
    stop: (pid) => stopTree(pid, 1_000),
    start: async (harness, line) => {
      started.push({ harness, line });
      return ["sh", "-c", 'printf "%s %s\\n" "$KIWI_HOME" "$1"; exec sleep 60', "agent", line];
    },
  };

  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("before any agent, the server isn't even started, and the list is empty", async () => {
    expect(await agentVerb("agents", {}, d)).toEqual({ agents: [] });
    expect(await own.alive()).toBe(false);
  });

  test("agent-new starts the server, opens the agent in its folder with the daemon's Kiwi home, and it runs the line", async () => {
    const r = await agentVerb("agent-new", { harness: "claude", dir, line: "kiwi join mc2-abc", name: "ann" }, d);
    expect(started).toEqual([{ harness: "claude", line: "kiwi join mc2-abc" }]);
    const { pane } = (r as { placed: { pane: string } }).placed;
    const screen = await until("the line on screen", async () => {
      const s = (await own.tmux(["capture-pane", "-p", "-t", pane])).stdout;
      return s.includes("kiwi join mc2-abc") ? s : null;
    });
    expect(screen).toContain(`${home} kiwi join mc2-abc`);
    const { agents } = (await agentVerb("agents", {}, d)) as { agents: { pane: string; name: string; dir: string }[] };
    expect(agents).toEqual([expect.objectContaining({ pane, name: "ann", dir })]);
  });

  test("agent-seat refuses another command or other environment, and opens a seat's command in its folder", async () => {
    await expect(agentVerb("agent-seat", { dir, name: "ann", argv: ["sh", "-c", "echo hi"] }, d)).rejects.toThrow(/only kiwi up --seat or kiwi loop/);
    await expect(agentVerb("agent-seat", { dir, name: "ann", argv: ["kiwi", "up", "--seat", "ann"], env: { PATH: "/evil" } }, d)).rejects.toThrow(/takes only/);
    const seat = { ...d, kiwi: () => ["sh", "-c", 'echo "seat $KIWI_SEAT_TOKEN"; exec sleep 60', "kiwi"] };
    const r = await agentVerb("agent-seat", { dir, name: "ann", argv: [...seat.kiwi(), "up", "--seat", "ann"], env: { KIWI_SEAT_TOKEN: "t0k" } }, seat);
    const { pane } = (r as { placed: { pane: string } }).placed;
    await until("the seat's command to run", async () => (await own.tmux(["capture-pane", "-p", "-t", pane])).stdout.includes("seat t0k"));
    await agentVerb("agent-close", { pane }, d);
  });

  test("a bad request is refused before anything opens", async () => {
    await expect(agentVerb("agent-new", { harness: "claude", dir: "relative", line: "x" }, d)).rejects.toThrow(/absolute path/);
    await expect(agentVerb("agent-new", { harness: "claude", dir: join(dir, "missing"), line: "x" }, d)).rejects.toThrow(/isn't a folder/);
    await expect(agentVerb("agent-new", { dir, line: "x" }, d)).rejects.toThrow(/needs/);
    await expect(agentVerb("agent-stop", { pane: "3; kill-server" }, d)).rejects.toThrow(/pane id/);
    await expect(agentVerb("agent-restart", { pane: "%999" }, d)).rejects.toThrow(/no agent in pane %999/);
  });

  test("stop, restart and close act on that pane", async () => {
    const { agents } = (await agentVerb("agents", {}, d)) as { agents: { pane: string }[] };
    const pane = agents[0]!.pane;
    await agentVerb("agent-stop", { pane }, d);
    await until("it to stop", async () => ((await agentVerb("agents", {}, d)) as { agents: { pane: string; dead: boolean }[] }).agents.find((a) => a.pane === pane && a.dead));
    await agentVerb("agent-restart", { pane }, d);
    await until("it to run again", async () => ((await agentVerb("agents", {}, d)) as { agents: { pane: string; dead: boolean }[] }).agents.find((a) => a.pane === pane && !a.dead));
    await agentVerb("agent-close", { pane }, d);
    expect(await agentVerb("agents", {}, d)).toEqual({ agents: [] });
  });
});

describe.skipIf(!tmux || !findVtLibrary())("the agents list reads each pane's screen through libghostty", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-as-"));
  const dir = realpathSync(mkdtempSync(join(home, "work-")));
  const own = new OwnTmux(home, tmux!, { reattachMs: 50 });
  const d: AgentDeps = {
    own,
    home,
    config: () => ({ channels: {}, bindings: {} }) as unknown as Config,
    kiwi: () => ["kiwi"],
    stop: (pid) => stopTree(pid, 1_000),
    start: async (_harness, line) => ["sh", "-c", 'printf "%s\\n" "$1"; exec sleep 60', "agent", line],
  };

  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("a busy screen, a question and an empty prompt read as working, waiting and idle", async () => {
    await agentVerb("agent-new", { harness: "claude", dir, line: "✻ Working… (esc to interrupt)", name: "busy" }, d);
    await agentVerb("agent-new", { harness: "claude", dir, line: "Do you want to make this edit? (y/n)", name: "asking" }, d);
    await agentVerb("agent-new", { harness: "claude", dir, line: ">", name: "idle" }, d);
    const read = await until("every pane's screen read", async () => {
      const { agents } = (await agentVerb("agents", {}, d)) as { agents: OwnAgent[] };
      const by = Object.fromEntries(agents.map((a) => [a.name, a.activity]));
      return by["busy"] === "working" && by["asking"] === "waiting" && by["idle"] === "idle" ? by : null;
    });
    expect(read).toEqual({ busy: "working", asking: "waiting", idle: "idle" });
  });
});

test("kiwi agents finds one agent by its handle, its window's name or its pane, and says when a name is ambiguous", () => {
  const a = (pane: string, name: string, seat: { alias: string; as: string } | null) => ({
    pane,
    window: "@1",
    name,
    dir: "/w",
    dead: false,
    activity: null,
    seat: seat && { ...seat, code: null, harness: "claude" },
  });
  const listed = [a("%1", "builder", { alias: "dev", as: "ann" }), a("%2", "builder", { alias: "ops", as: "bo" }), a("%3", "codex", null)];
  expect(pickAgent(listed, "ann")).toMatchObject({ pane: "%1" });
  expect(pickAgent(listed, "%3")).toMatchObject({ pane: "%3" });
  expect(pickAgent(listed, "codex")).toMatchObject({ pane: "%3" });
  expect(pickAgent(listed, "builder")).toBe("2 agents answer to builder: name one by its pane (%1, %2) or pass -c CHANNEL");
  expect(pickAgent(listed, "builder", "ops")).toMatchObject({ pane: "%2" });
  expect(pickAgent(listed, "nobody")).toContain("no agent named nobody");
});

test("agent-seat runs only this kiwi's up --seat or loop, never another command", () => {
  const kiwi = ["/opt/bun", "/opt/kiwi.js"];
  expect(seatCommand([...kiwi, "up", "--seat", "ann", "-c", "dev"], kiwi)).toBe(true);
  expect(seatCommand([...kiwi, "loop", "--harness", "codex", "-c", "dev", "--as", "bo"], kiwi)).toBe(true);
  expect(seatCommand([...kiwi, "send", "hi"], kiwi)).toBe(false);
  expect(seatCommand(["/bin/sh", "/opt/kiwi.js", "up", "--seat", "ann"], kiwi)).toBe(false);
  expect(seatCommand(kiwi, kiwi)).toBe(false);
  expect(seatCommand(["rm", "-rf", "/"], kiwi)).toBe(false);
});

test("kiwi up opens a seat that lived in Kiwi's own tmux there, and every other seat in the person's tmux", async () => {
  const opened: string[] = [];
  const at = (as: string) => ({ alias: "dev", as, dir: "/w" });
  const own: Launcher = { name: "own", open: async (a) => (opened.push(`own:${a.as}`), null) };
  const theirs: Launcher = { name: "tmux", open: (a) => (opened.push(`tmux:${a.as}`), null) };
  const both = placedLauncher(own, theirs, (a) => a.as === "ann");
  await both.open(at("ann"), []);
  await both.open(at("bo"), []);
  expect(opened).toEqual(["own:ann", "tmux:bo"]);
  expect(both.name).toBe("tmux");
  const onlyOwn = placedLauncher(own, null, (a) => a.as === "ann");
  await onlyOwn.open(at("cy"), []);
  expect(opened.at(-1)).toBe("own:cy");
});
