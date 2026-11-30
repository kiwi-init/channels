import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paneFor } from "../src/daemon/wake.ts";
import { typeWake } from "../src/daemon/wake-pane.ts";
import { findVtLibrary } from "../src/own-tools.ts";
import { ownPane } from "../src/own-tmux/pane.ts";
import { OWN_SESSION, OwnTmux } from "../src/own-tmux/server.ts";
import { ownTmuxBin } from "./own-tmux-bin.ts";

setDefaultTimeout(30_000);

const tmux = ownTmuxBin();
const lib = findVtLibrary();
const screens = join(import.meta.dir, "fixtures", "harness-screens");

async function until<T>(what: string, check: () => T | null | undefined | false): Promise<T> {
  const end = Date.now() + 8_000;
  for (;;) {
    const got = check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

describe.skipIf(!tmux || !lib)("wake by typing into an agent in Channels' own tmux", () => {
  const home = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "kiwi-ow-"));
  const own = new OwnTmux(home, tmux!);
  const agent = async (screen: string): Promise<string> => {
    const script = join(home, `${screen}.sh`);
    writeFileSync(script, `stty -echo; cat '${join(screens, `${screen}.vt`)}'; IFS= read -r line; printf '\\nwoke: %s\\n' "$line"; exec cat\n`, { mode: 0o755 });
    const r = await own.tmux(["new-window", "-d", "-t", `=${OWN_SESSION}:`, "-P", "-F", "#{pane_id}", "sh", script]);
    const pane = r.stdout.trim();
    await until(`${screen}'s screen`, () => own.vt(pane)?.screen().includes("────"));
    return pane;
  };

  beforeAll(async () => {
    await own.ensure();
  });
  afterAll(async () => {
    await own.kill();
    rmSync(home, { recursive: true, force: true });
  });

  test("Claude Code at its empty prompt gets the wake typed and Enter pressed, through the control client", async () => {
    const pane = await agent("claude-idle");
    const typed = await typeWake(ownPane(own, pane), "you have 2 new messages", "claude", 100);
    expect(typed).toEqual({ ok: true });
    await until("the wake to arrive", () => own.vt(pane)?.screen().includes("woke: you have 2 new messages"));
  });

  test("a half-typed prompt is never typed over, nor a turn or a question interrupted", async () => {
    for (const [screen, why] of [
      ["claude-draft", /started typing/],
      ["claude-busy", /middle of a turn/],
      ["claude-permission", /asking a question/],
    ] as const) {
      const pane = await agent(screen);
      const typed = await typeWake(ownPane(own, pane), "you have 2 new messages", "claude", 100);
      expect([screen, typed.ok]).toEqual([screen, false]);
      if (!typed.ok) expect(typed.why).toMatch(why);
      await Bun.sleep(200);
      expect(own.vt(pane)!.screen()).not.toContain("woke:");
    }
  });

  test("a pane in Channels' tmux is read from its Vt; any other tmux pane still through capture-pane", async () => {
    const pane = await agent("claude-idle");
    expect(paneFor({ socket: own.socket, pane }, own, tmux!)?.look?.()).toBeTruthy();
    expect(paneFor({ socket: "/tmp/someone-elses.sock", pane }, own, tmux!)?.look).toBeUndefined();
    expect(paneFor({ socket: own.socket, pane: "%99999" }, own, tmux!)).toBeNull();
  });
});
