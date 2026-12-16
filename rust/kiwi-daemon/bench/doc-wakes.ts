// End to end check of doc wakes against a real relay: a local bun relay, one channel, an
// agent seated in a folder with Claude Code's listen hook, the Rust daemon hosting its seat.
// The owner writes "@wren …" in #general's shared doc; the daemon follows that doc on the
// seat's socket, queues a doc wake, and the waiting listen hook hands it over (exit 2).
// The next prompt hook doesn't show it again.
//
//   bun rust/kiwi-daemon/bench/doc-wakes.ts <path to the channels binary>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markSent, newBlock } from "../../../packages/core/src/doc/blocks.ts";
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

// The owner follows the channel live and opens #general's doc (which announces it).
const live = new AbortController();
await new Promise<void>((done) => void ch.ownerCh.stream(0, () => {}, { signal: live.signal, onReady: () => done() }));
const general = await ch.ownerCh.threadDoc("main");
await general.whenSynced();

// Claude Code with Kiwi's listening hooks installed.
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
const listening = Bun.spawn([bin, "hook", "listen", "--harness=claude"], { cwd: work, env, stdin: new Blob([JSON.stringify({ session_id: "s1", cwd: work })]), stdout: "pipe", stderr: "pipe" });
// The listener makes the seat worth following; give the daemon a moment to subscribe.
await Bun.sleep(3000);
const wrote = performance.now();
const { id } = newBlock(general.doc, "text", "owner", "@wren can you check the plan before we ship?");
markSent(general.doc, id);
await general.flush();
const timeout = setTimeout(() => listening.kill(), 20_000);
const code = await listening.exited;
clearTimeout(timeout);
const listen = { code, err: await new Response(listening.stderr).text(), ms: Math.round(performance.now() - wrote) };
const after = await hook();
const queue = readFileSync(join(home, "doc-wakes", safe("main"), "wren.wakes"), "utf8");
const told = readFileSync(join(home, "doc-wakes", safe("main"), "wren.told"), "utf8");
const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${proc.pid}/status`, "utf8"))?.[1] ?? 0);
live.abort();
proc.kill();
await proc.exited;
server.stop(true);
rmSync(data, { recursive: true, force: true });
console.log(JSON.stringify({ start: start.ms, listen, after, queued: queue.trim().split("\n").length, told: told.trim(), rssKb: rss }, null, 2));
const ok = listen.code === 2 && listen.err.includes("can you check the plan") && !after.out.includes("check the plan");
if (!ok) {
  console.error("doc wake bench failed");
  process.exit(1);
}
process.exit(0);
