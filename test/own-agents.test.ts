import { ownTmuxBin } from "./own-tmux-bin.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { agentArgv, closeAgent, harnessBin, listAgents, openWindow, restartAgent, restartArgv, seatIn, stopAgent, windowName } from "../src/own-tmux/agents.ts";
import { OwnTmux } from "../src/own-tmux/server.ts";
import { stopTree } from "../src/stop-tree.ts";
import type { Vt } from "../src/vt/vt.ts";
import { NEW_AGENT_HARNESSES } from "@kiwi/core/new-agent.ts";
import { harnessInventory } from "../src/harness-inventory.ts";
import { LOOP_HARNESSES, recipeFor } from "../src/loop/recipes.ts";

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

const quickStop = (pid: number) => stopTree(pid, 1_000);

describe("what a new agent runs", () => {
  test("a harness that takes its first prompt as an argument starts through the login shell, with the join line as that prompt", () => {
    const argv = agentArgv("claude", "  kiwi join mc2-abc --nick builder  ", "/opt/bin/claude", "/bin/zsh");
    expect(argv.slice(0, 1)).toEqual(["/usr/bin/env"]);
    expect(argv).toContain("-u");
    expect(argv.slice(argv.indexOf("/bin/zsh"), argv.indexOf("/bin/zsh") + 4)).toEqual(["/bin/zsh", "-ilc", 'exec "$@"', "kiwi-launch"]);
    expect(argv.slice(-3)).toEqual(["/opt/bin/claude", "--", "kiwi join mc2-abc --nick builder"]);
  });

  test("a harness that needs its first prompt typed, an unknown one, or an empty or huge line is refused", () => {
    expect(() => agentArgv("kimi", "kiwi join x", "kimi")).toThrow(/typed into its window/);
    expect(() => agentArgv("not-a-harness", "kiwi join x", "x")).toThrow(/doesn't start not-a-harness/);
    expect(() => agentArgv("claude", "   ", "claude")).toThrow(/first prompt/);
    expect(() => agentArgv("claude", "x".repeat(5000), "claude")).toThrow(/first prompt/);
  });

  test("the harness is the one on the login shell's PATH, the one New agent lists, even when this process's PATH has another first; else a clear error", async () => {
    const [first, login] = [mkdtempSync(join(tmpdir(), "kiwi-bin-")), mkdtempSync(join(tmpdir(), "kiwi-login-"))];
    const saved = process.env.PATH;
    try {
      for (const d of [first, login]) writeFileSync(join(d, "claude"), "#!/bin/sh\necho '2.1.332 (Claude Code)'\n", { mode: 0o755 });
      process.env.PATH = `${first}:${saved ?? ""}`;
      expect(await harnessBin("claude", async () => login)).toBe(join(login, "claude"));
      expect((await harnessInventory(login)).find((r) => r.harness === "claude")?.path).toBe(join(login, "claude"));
      await expect(harnessBin("claude", async () => "/nowhere/either")).rejects.toThrow(/claude isn't on your login shell's PATH/);
    } finally {
      process.env.PATH = saved;
      for (const d of [first, login]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("a window is named after the agent, keeping only safe characters, else after its harness", () => {
    expect(windowName("builder-two", "claude")).toBe("builder-two");
    expect(windowName("b;uild er$(x)", "codex")).toBe("builderx");
    expect(windowName(undefined, "codex")).toBe("codex");
    expect(windowName("💥", "grok")).toBe("grok");
  });
});

describe("the seat in a pane", () => {
  const socket = "/tmp/kiwi/tmux/channels.sock";
  const cfg = {
    channels: {},
    bindings: {
      "/work/a": { alias: "dev", as: "ann", harness: "claude", tmux: { socket, pane: "%3" } },
      "/work/b": [
        { alias: "dev", as: "bo", harness: "codex", loop: true, tmux: { socket, pane: "%4" } },
        { alias: "dev", as: "cy", harness: "opencode", tmux: { socket, pane: "%5" } },
      ],
      "/work/c": { alias: "dev", as: "di", harness: "claude", tmux: { socket: "/tmp/other.sock", pane: "%3" } },
    },
  } as unknown as Config;

  test("is the seat whose recorded place is that pane on that server", () => {
    expect(seatIn(cfg, socket, "%3")?.record.as).toBe("ann");
    expect(seatIn(cfg, socket, "%4")?.dir).toBe("/work/b");
    expect(seatIn(cfg, "/tmp/other.sock", "%3")?.record.as).toBe("di");
    expect(seatIn(cfg, socket, "%9")).toBeNull();
  });

  test("restarts as kiwi up --seat for Claude, kiwi loop for a loop seat, and its first command for anything else", () => {
    expect(restartArgv(["kiwi"], seatIn(cfg, socket, "%3"))).toEqual(["kiwi", "up", "--seat", "ann", "-c", "dev"]);
    expect(restartArgv(["kiwi"], seatIn(cfg, socket, "%4"))).toEqual(["kiwi", "loop", "--harness", "codex", "-c", "dev", "--as", "bo"]);
    expect(restartArgv(["kiwi"], seatIn(cfg, socket, "%5"))).toBeNull();
    expect(restartArgv(["kiwi"], null)).toBeNull();
  });
});

describe.skipIf(!tmux)("agents in Kiwi's own tmux", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-oa-"));
  const own = new OwnTmux(home, tmux!, { vt: null, reattachMs: 50 });
  const dir = realpathSync(mkdtempSync(join(home, "work-")));
  const none = { channels: {}, bindings: {} } as unknown as Config;
  const pidOf = async (pane: string) => Number((await own.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"])).stdout.trim());

  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("a new agent opens in its own window, in its folder, and is listed without the server's hold window", async () => {
    await own.ensure();
    const placed = await openWindow(own, { dir, name: "ann" }, ["sh", "-c", "echo hi; exec sleep 60"]);
    expect(placed.pane).toMatch(/^%\d+$/);
    const listed = await until("the agent in the list", async () => (await listAgents(own, none)).find((a) => a.pane === placed.pane));
    expect(listed).toMatchObject({ name: "ann", dir, dead: false, seat: null });
    expect((await listAgents(own, none)).map((a) => a.name)).toEqual(["ann"]);
  });

  test("stopping keeps its pane, dead, so it can start again; restarting runs it again in the same pane", async () => {
    const [agent] = await listAgents(own, none);
    const before = await pidOf(agent!.pane);
    await stopAgent(own, agent!.pane, quickStop);
    await until("the pane to be dead", async () => (await listAgents(own, none)).find((a) => a.pane === agent!.pane && a.dead));
    await stopAgent(own, agent!.pane, quickStop);
    await restartAgent(own, agent!.pane, dir, ["sh", "-c", "exec sleep 60"], quickStop);
    const back = await until("the pane alive again", async () => (await listAgents(own, none)).find((a) => a.pane === agent!.pane && !a.dead));
    expect(back.pane).toBe(agent!.pane);
    expect(await pidOf(agent!.pane)).not.toBe(before);
    const opt = await own.tmux(["show-options", "-p", "-t", agent!.pane, "remain-on-exit"]);
    expect(opt.stdout.trim()).toBe("");
  });

  test("restarting with nothing to resume runs its first command again", async () => {
    const placed = await openWindow(own, { dir, name: "bo" }, ["sh", "-c", "exec sleep 60"]);
    const before = await pidOf(placed.pane);
    await restartAgent(own, placed.pane, dir, null, quickStop);
    await until("a new process in the pane", async () => (await pidOf(placed.pane)) !== before && !(await listAgents(own, none)).find((a) => a.pane === placed.pane)?.dead);
  });

  test("closing stops the agent and removes its window; an unknown pane is an error", async () => {
    for (const a of await listAgents(own, none)) await closeAgent(own, a.pane, quickStop);
    expect(await listAgents(own, none)).toEqual([]);
    expect(await own.alive()).toBe(true);
    await expect(stopAgent(own, "%999", quickStop)).rejects.toThrow(/no pane %999/);
  });
});

test("stopTree refuses pid 0, 1 or a non-number, which would signal a whole process group or init", async () => {
  for (const pid of [0, 1, -1, Number.NaN, 2.5]) await expect(stopTree(pid, 10)).rejects.toThrow(/refusing to stop process/);
});

test("the list says what each pane's screen shows, read from its terminal, and which channel its seat is in", async () => {
  const screens: Record<string, string> = { "%1": "✻ Thinking… (esc to interrupt)", "%2": "Do you want to make this edit?\n❯ 1. Yes", "%3": "> " };
  const rows = ["%1\t@1\tann\t/w\t0\t", "%2\t@2\tbo\t/w\t0\t", "%3\t@3\tcy\t/w\t0\t", "%4\t@4\tdee\t/w\t1\t", "%5\t@5\teve\t/w\t0\t"];
  const t = {
    socket: "/s",
    tmux: async () => ({ status: 0, stderr: "", stdout: rows.join("\n") }),
    vt: (pane: string) => {
      const screen = screens[pane];
      return screen === undefined ? null : ({ screen: () => screen, look: () => null } as unknown as Vt);
    },
  };
  const cfg = { channels: { dev: { code: "mc2-dev" } }, bindings: { "/w": { alias: "dev", as: "ann", harness: "claude", tmux: { socket: "/s", pane: "%1" } } } } as unknown as Config;
  const listed = await listAgents(t, cfg);
  expect(listed.map((a) => [a.pane, a.activity])).toEqual([
    ["%1", "working"],
    ["%2", "waiting"],
    ["%3", "idle"],
    ["%4", null],
    ["%5", null],
  ]);
  expect(listed[0]!.seat).toEqual({ alias: "dev", code: "mc2-dev", as: "ann", harness: "claude" });
  expect(listed[1]!.seat).toBeNull();
});

test("the app offers New agent for exactly the harnesses the daemon can start", () => {
  const offered: string[] = [...NEW_AGENT_HARNESSES];
  expect(offered.sort()).toEqual(LOOP_HARNESSES.filter((h) => !recipeFor(h).screen).sort());
});
