import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hooksFixture } from "./hooks-fixture.ts";
import { spawnOwned } from "./owned.ts";

setDefaultTimeout(60_000);

const DEAD = 2 ** 22 + 12345;

const shimDir = mkdtempSync(join(tmpdir(), "kiwi-home-tmux-"));
const shim = join(shimDir, "tmux");
const stranger = spawnOwned(["sleep", "300"]);
writeFileSync(shim, ["#!/bin/sh", 'case "$7" in', `  %7|%8) echo "\${PANE_PID:-${process.pid}}" ;;`, "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });

const pane = (agent: string, id: string) => ({ TMUX: `${join(agent, "tmux", "channels.sock")},4242,0`, TMUX_PANE: id, KIWI_TMUX: shim });

const fixture = hooksFixture({ prefix: "kiwi-home-agent", sessionId: "home-session", channel: "home", transport: { kind: "direct" }, env: ({ agent }) => ({ HOME: agent, ...pane(agent, "%7") }) });
const { agent, owner, ok, hook, session } = fixture;

beforeAll(() => fixture.start());
afterAll(() => {
  fixture.dispose();
  stranger.kill();
  rmSync(shimDir, { recursive: true, force: true });
});

const send = (text: string) => ok(owner, ["send", `@${fixture.me} ${text}`], { CLAUDECODE: "" });
const stopAs = (id: string, extra: Record<string, string>, cwd = agent) =>
  ok(agent, ["hook", "stop"], { ...session(id), HOME: agent, CLAUDE_PROJECT_DIR: cwd, ...extra }, JSON.stringify({ session_id: id, cwd }));

test("an agent Channels started in the home folder has its seat there: its session's Stop hook hands it the owner's message (T539)", async () => {
  await send("hello from home");
  expect(await hook("stop")).toContain("hello from home");
});

test("another session in the home folder isn't that agent, in a terminal of its own or another pane of Kiwi's tmux", async () => {
  await send("only for the agent");
  expect(await stopAs("terminal-session", {})).not.toContain("only for the agent");
  expect(await stopAs("next-pane-session", pane(agent, "%8"))).not.toContain("only for the agent");
  expect(await hook("stop")).toContain("only for the agent");
});

test("a new session in the agent's own pane, as after a restart, takes the seat back", async () => {
  await send("after the restart");
  expect(await stopAs("restarted-session", pane(agent, "%7"))).toContain("after the restart");
});

test("the pane counts as Kiwi's own when tmux names its socket by another path to the same file", async () => {
  mkdirSync(join(agent, "tmux"), { recursive: true });
  writeFileSync(join(agent, "tmux", "channels.sock"), "");
  await send("through the real path");
  expect(await stopAs("real-path-session", { TMUX: `${realpathSync(join(agent, "tmux", "channels.sock"))},4242,0`, TMUX_PANE: "%7", KIWI_TMUX: shim })).toContain("through the real path");
});

test("a session whose terminal only says it's in the agent's pane, where tmux shows another process, doesn't take the seat", async () => {
  await send("not through a borrowed pane");
  expect(await stopAs("borrowed-pane-session", { ...pane(agent, "%7"), PANE_PID: String(stranger.pid) })).not.toContain("not through a borrowed pane");
  expect(await hook("stop")).toContain("not through a borrowed pane");
});

test("a session a person starts in the home folder, or in a folder under it with no seat of its own, never resolves to the agent's seat", async () => {
  const home = realpathSync(agent);
  const sub = join(home, "code", "site");
  mkdirSync(sub, { recursive: true });
  await send("not for a person's session");
  expect(await stopAs("person-in-home", {}, home)).not.toContain("not for a person's session");
  expect(await stopAs("person-in-subfolder", {}, sub)).not.toContain("not for a person's session");
  expect(await stopAs("pane-in-subfolder", pane(agent, "%8"), sub)).not.toContain("not for a person's session");
  expect(await hook("stop")).toContain("not for a person's session");
});

test("with the agent's Claude gone, a person's session in the home folder or a folder under it still doesn't take its seat", async () => {
  const path = join(agent, "config.json");
  type Seat = { as: string; pid?: number; started?: string };
  const cfg = JSON.parse(readFileSync(path, "utf8")) as { bindings?: Record<string, Seat | Seat[]> };
  for (const [dir, v] of Object.entries(cfg.bindings ?? {})) {
    const seats = (Array.isArray(v) ? v : [v]).map((s) => (s.as === fixture.me ? { ...s, pid: DEAD, started: undefined } : s));
    cfg.bindings![dir] = Array.isArray(v) ? seats : seats[0]!;
  }
  writeFileSync(path, JSON.stringify(cfg, null, 2));
  const home = realpathSync(agent);
  const sub = join(home, "code", "site");
  await send("still not for a person's session");
  expect(await stopAs("person-in-home-later", {}, home)).not.toContain("still not for a person's session");
  expect(await stopAs("person-in-subfolder-later", {}, sub)).not.toContain("still not for a person's session");
  expect(await hook("stop")).toContain("still not for a person's session");
});
