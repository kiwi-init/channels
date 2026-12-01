import { ownTmuxBin } from "./own-tmux-bin.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { saveConfig } from "../src/config.ts";
import { daemonAgent, daemonHarnesses, startDaemon, type Daemon, type PairedMachine } from "../src/daemon.ts";
import { saveMachine } from "../src/machine.ts";
import { EVENTS } from "../src/hooks/self.ts";
import { ownTmuxSocket } from "../src/own-tmux/server.ts";
import type { OwnAgent } from "../src/own-tmux/agents.ts";
import { startRelay } from "../src/relay/bun.ts";
import { memoryBudget } from "./check.ts";
import { pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";
import { spawnOwned, spawnOwnedSync } from "./owned.ts";

setDefaultTimeout(90_000);

const tmux = ownTmuxBin();
const main = join(import.meta.dir, "..", "src", "cli", "main.ts");

async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe.skipIf(!tmux || process.platform === "win32")("kiwi new and kiwi agents, through the daemon and Kiwi's own tmux", () => {
  const root = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-new-"));
  const home = join(root, "h");
  const bin = join(root, "bin");
  const work = join(root, "work");
  const dataDir = join(root, "relay");
  const claudeDir = join(root, "claude");
  const decoy = join(root, "daemon-path");
  const login = join(root, "login");
  const saved = { KIWI_HOME: process.env.KIWI_HOME, PATH: process.env.PATH, SHELL: process.env.SHELL, KIWI_TMUX: process.env.KIWI_TMUX, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  let relay: ReturnType<typeof startRelay> | undefined;
  let daemon: Daemon | undefined;
  let env: Record<string, string> = {};
  let ownerCh: Channel;
  let s: OwnerSetup;

  const kiwi = async (...argv: string[]) => {
    const p = spawnOwned([process.execPath, main, ...argv], { env, cwd: work, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([p.stdout.text(), p.stderr.text(), p.exited]);
    return { status, stdout, stderr };
  };
  const screen = async (pane: string) => (await spawnOwned([tmux!, "-S", ownTmuxSocket(home), "capture-pane", "-p", "-J", "-S", "-200", "-t", pane], { stdout: "pipe" }).stdout.text()) || "";
  const agents = async () => ((await daemonAgent("agents"))["agents"] ?? []) as OwnAgent[];

  beforeAll(async () => {
    for (const d of [home, bin, work, dataDir, claudeDir, decoy]) mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(decoy, "claude"), `#!/bin/sh\n[ "$1" = --version ] && { echo '2.1.332 (Claude Code)'; exit 0; }\necho "the claude on the daemon's own PATH"\nexec sleep 120\n`, { mode: 0o755 });
    writeFileSync(login, `#!/bin/sh\n[ "$1" = "-ilc" ] || exit 3\nshift\nPATH='${bin}:/usr/bin:/bin'; export PATH\nexec /bin/sh -c "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "kiwi"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(main)} "$@"\n`, { mode: 0o755 });
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\n[ "$1" = --version ] && { echo '2.1.332 (Claude Code)'; exit 0; }\nprintf 'listening hooks at start: %s\\n' "$(grep -c asyncRewake ${JSON.stringify(join(claudeDir, "settings.json"))} 2>/dev/null)"\nfor a; do p=$a; done\nprintf 'first prompt: %s\\n' "$p"\nPATH=${bin}:$PATH KIWI_MODEL=test-model sh -c "$p"\nexec sleep 120\n`,
      { mode: 0o755 },
    );
    process.env.KIWI_HOME = home;
    process.env.PATH = `${decoy}:${bin}:${saved.PATH ?? ""}`;
    process.env.SHELL = login;
    process.env.KIWI_TMUX = tmux!;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    relay = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
    s = await setupChannel(relay.url.origin);
    ownerCh = s.ownerCh;
    saveConfig({ channels: { team: { ...s.access, relay: relay.url.origin, code: s.code } } } as never);
    daemon = await startDaemon();
  });

  afterAll(async () => {
    spawnOwnedSync([tmux!, "-S", ownTmuxSocket(home), "kill-server"]);
    await daemon?.stop().catch(() => {});
    relay?.stop(true);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("kiwi new puts in Claude Code's hooks, listening ones too, before it starts it in its folder with the channel's join line, and the join shows its 6 digits on the pane", async () => {
    const r = await kiwi("new", "-c", "team", "--nick", "builder", "--folder", work);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/started claude in .*work, pane %\d+ of Kiwi's tmux: it asks to join team/);
    const [agent] = await until("the agent listed", async () => {
      const a = await agents();
      return a.length ? a : null;
    });
    expect(agent).toMatchObject({ name: "builder", dir: realpathSync(work), seat: null });
    const budget = memoryBudget();
    const request = await until("the owner to see its request with a code", async () => {
      const [req] = await ownerCh.requests({ budget });
      return req?.check === "ready" ? req : null;
    }).catch(async (err: Error) => {
      throw new Error(`${err.message}; the pane shows:\n${await screen(agent!.pane)}`);
    });
    const shown = await until("the same code on the pane", async () => {
      const s = await screen(agent!.pane);
      return s.includes(`verification code ${request.code}`) ? s : null;
    });
    expect(shown).toContain(`listening hooks at start: ${Object.keys(EVENTS).length}`);
    expect(shown).toContain("first prompt: sh -c ");
    expect(shown).toContain("join mc2-");
    expect(shown).toContain("--nick builder");
  });

  test("kiwi agents lists it, and stop, restart and close act on it by name", async () => {
    const listed = await kiwi("agents");
    expect(listed.status).toBe(0);
    expect(listed.stdout).toMatch(/%\d+\s+running\s+builder, not joined yet/);
    expect((await kiwi("agents", "stop", "builder")).stdout).toMatch(/stopped builder/);
    await until("it stopped", async () => (await agents()).find((a) => a.dead));
    expect((await kiwi("agents", "restart", "builder")).stdout).toMatch(/restarted builder/);
    await until("it running again", async () => (await agents()).find((a) => !a.dead));
    expect((await kiwi("agents", "close", "builder")).stdout).toMatch(/closed builder/);
    expect(await agents()).toEqual([]);
    expect((await kiwi("agents")).stdout).toContain("no agents in Kiwi's tmux");
  });

  test("a wrong channel, folder or name says so and starts nothing", async () => {
    expect((await kiwi("new", "-c", "nope")).stderr).toContain('unknown channel "nope"');
    expect((await kiwi("new", "-c", "team", "--folder", join(root, "missing"))).stderr).toContain("isn't a folder");
    expect((await kiwi("agents", "stop", "nobody")).stderr).toContain("no agent named nobody");
    expect((await kiwi("agents", "dance", "x")).stderr).toContain("usage: kiwi agents");
  });

  test("New agent starts the claude its harness list shows, from the login shell's PATH, not one earlier on the daemon's own PATH (T503)", async () => {
    expect((await daemonHarnesses()).find((r) => r.harness === "claude")?.path).toBe(join(bin, "claude"));
    const r = await kiwi("new", "-c", "team", "--nick", "picked", "--folder", work);
    expect(r.status).toBe(0);
    const agent = await until("the agent listed", async () => (await agents()).find((a) => a.name === "picked"));
    const shown = await until("its claude to start", async () => {
      const s = await screen(agent.pane);
      return /first prompt:|daemon's own PATH/.test(s) ? s : null;
    });
    expect(shown).not.toContain("the claude on the daemon's own PATH");
    expect(shown).toContain("first prompt: sh -c ");
    expect((await kiwi("agents", "close", "picked")).stdout).toMatch(/closed picked/);
  });

  test("on a computer the owner paired, kiwi new's agent comes in seated with no click: its join carries an invite this computer signed", async () => {
    const pc = await pairComputer(s.person, "mac-mini");
    const paired: PairedMachine = { identity: pc.machine, label: "mac-mini", relay: s.relay, cert: pc.cert, person: { pk: s.person.pk, xpk: s.person.xpk!, name: "owner" } };
    saveMachine(paired);
    await ownerCh.delegate({ pk: pc.machine.pk, xpk: pc.machine.xpk! }, s.person.pk);
    const solo = join(root, "solo");
    mkdirSync(solo, { recursive: true });
    const r = await kiwi("new", "-c", "team", "--nick", "solo", "--folder", solo);
    expect(r.status).toBe(0);
    const agent = await until("the agent listed", async () => (await agents()).find((a) => a.name === "solo"));
    const seat = await until("solo seated with no click", async () => (await agents()).find((a) => a.pane === agent.pane)?.seat, 60_000).catch(async (err: Error) => {
      throw new Error(`${err.message}; the pane shows:\n${await screen(agent.pane)}`);
    });
    expect(seat).toMatchObject({ alias: "team" });
    expect((await ownerCh.members()).find((m) => m.name === seat.as)).toMatchObject({ kind: "agent", signedBy: pc.machine.pk });
    expect(await screen(agent.pane)).toContain("--invite ");
    expect((await kiwi("agents", "close", "solo")).status).toBe(0);
  });
});
