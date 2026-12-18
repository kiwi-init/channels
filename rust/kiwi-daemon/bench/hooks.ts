// End to end check of the hooks against a real relay: a local bun relay, one channel, an
// agent seated in a folder, the Rust daemon answering `channels hook <event>`. The session
// start shows the brief; the owner sends the agent two messages, which the prompt hook shows
// once and then nothing; a third one, the stop hook blocks on.
//
//   bun rust/kiwi-daemon/bench/hooks.ts <path to the channels binary>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../../../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel } from "../../../test/owner.ts";

const bin = process.argv[2]!;
const safe = (s: string) => [...s].map((c) => (/[a-z0-9_.-]/.test(c) ? c : `~${c.codePointAt(0)!.toString(16)}~`)).join("");

const data = mkdtempSync(join(tmpdir(), "kiwi-hook-"));
const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(data, "relay") });
const relay = server.url.origin;
const home = join(data, "home");
const work = join(data, "work");
mkdirSync(work, { recursive: true });
const ch = await setupChannel(relay);
const computer = await pairComputer(ch.person);
const a = await joinAgent(ch, "wren", computer, { auto: true });
mkdirSync(join(home, "identities", safe(ch.roomId)), { recursive: true });
writeFileSync(join(home, "identities", safe(ch.roomId), "wren.json"), JSON.stringify(a.id));
const access = (a.ch as unknown as { access: object }).access;
writeFileSync(
  join(home, "config.json"),
  JSON.stringify({ channels: { main: { ...access, relay, code: ch.code } }, bindings: { [work]: { alias: "main", as: "wren", harness: "claude", session: "s1" } } }),
);

// The agent has a card, and works in a git checkout: the hooks keep the card's repo and branch.
await a.ch.send("card: linux", { kind: "event", ev: { op: "card", os: "linux" } });
mkdirSync(join(work, ".git"), { recursive: true });
writeFileSync(join(work, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:kiwi-init/channels.git\n');
writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/tab-bar\n");

// Claude Code with Kiwi's listening hooks installed: the brief says messages arrive on their own.
const listenHook = [{ hooks: [{ type: "command", command: "kiwi hook listen # kiwi", asyncRewake: true, timeout: 7 * 24 * 3600 + 1 }] }];
mkdirSync(join(data, "claude"), { recursive: true });
writeFileSync(join(data, "claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: listenHook, UserPromptSubmit: listenHook, Stop: listenHook } }));

const proc = Bun.spawn([bin, "daemon", "run", "--home", home], { stderr: "inherit" });
for (let i = 0; i < 100; i++) {
  try {
    readFileSync(join(home, "daemon.token"));
    break;
  } catch {
    await Bun.sleep(50);
  }
}
const env = { ...process.env, CHANNELS_HOME: home, KIWI_HOME: home, CLAUDECODE: "1", AI_AGENT: "claude-code_2-1-300_cli", CLAUDE_CONFIG_DIR: join(data, "claude") };
const hook = async (event = "prompt", input: object = {}) => {
  const t = performance.now();
  const p = Bun.spawn([bin, "hook", event, "--harness=claude"], { cwd: work, env, stdin: new Blob([JSON.stringify({ session_id: "s1", cwd: work, ...input })]), stdout: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return { out, ms: Math.round(performance.now() - t) };
};

const start = await hook("session-start", { source: "startup" });
const before = await hook();
await ch.ownerCh.send("wren, how is the tab bar going?", { to: ["wren"] });
await ch.ownerCh.send("and the icons?", { to: ["wren"] });
const first = await hook();
const again = await hook();
const quiet = await hook("stop");
await ch.ownerCh.send("one more: ship it today?", { to: ["wren"] });
const stop = await hook("stop");
// A context past the line, with a task of wren's open: the next stop asks for its checkpoint, once.
await ch.ownerCh.send("task: the tab bar", { kind: "event", ev: { op: "task.add", title: "the tab bar", owner: "wren" } });
const transcript = join(data, "t.jsonl");
writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 10, cache_read_input_tokens: 260_000 } } })}\n`);
const full = await hook("stop", { transcript_path: transcript });
const fullAgain = await hook("stop", { transcript_path: transcript });
// Claude Code's listen hook waits until a message comes, then hands it over on stderr, exit 2.
const listening = Bun.spawn([bin, "hook", "listen", "--harness=claude"], { cwd: work, env, stdin: new Blob([JSON.stringify({ session_id: "s1", cwd: work })]), stdout: "pipe", stderr: "pipe" });
await Bun.sleep(800);
const sent = performance.now();
await ch.ownerCh.send("are you there?", { to: ["wren"] });
const code = await listening.exited;
const listen = { code, err: await new Response(listening.stderr).text(), ms: Math.round(performance.now() - sent) };
const cards = (await ch.ownerCh.history(0)).messages.filter((m) => m.from === "wren" && m.kind === "event").map((m) => ({ seq: m.seq, body: m.body, ev: (m as { ev?: unknown }).ev }));
console.log(JSON.stringify({ start, before, first, again, quiet, stop, full, fullAgain, listen, cards }, null, 2));
proc.kill();
server.stop(true);
rmSync(data, { recursive: true, force: true });
process.exit(0);
