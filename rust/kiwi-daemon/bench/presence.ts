// End to end check of presence against a real relay: a local bun relay, one channel, an
// agent seated in a folder with Claude Code, the Rust daemon hosting its seat, and the
// owner following the channel from the TypeScript client.
// - The owner hears wren's signed beacon from the Rust daemon (client "daemon").
// - The daemon's `who` asks the room; the owner answers; `who` names the owner and wren.
//
//   bun rust/kiwi-daemon/bench/presence.ts <path to the channels binary>
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../../../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel } from "../../../test/owner.ts";

const bin = process.argv[2]!;
const safe = (s: string) => [...s].map((c) => (/[a-z0-9_.-]/.test(c) ? c : `~${c.codePointAt(0)!.toString(16)}~`)).join("");

const data = mkdtempSync(join(tmpdir(), "kiwi-presence-"));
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

// The owner follows the channel, says it's here, and answers presence queries.
const heard: { from: string; client: string; sigOk: boolean; reach?: string; query?: boolean }[] = [];
const live = new AbortController();
let say: ((p: { client: string }) => Promise<void>) | undefined;
await new Promise<void>(
  (done) =>
    void ch.ownerCh.stream(0, () => {}, {
      signal: live.signal,
      onReady: () => done(),
      onOpen: ({ presence }) => {
        say = presence;
        void presence({ client: "tail" });
      },
      onPresence: (p) => {
        heard.push({ from: p.from, client: p.client, sigOk: p.sigOk, ...(p.reach ? { reach: p.reach } : {}), ...(p.query ? { query: true } : {}) });
        if (p.query) void say?.({ client: "tail" });
      },
    }),
);
const proc = Bun.spawn([bin, "daemon", "run", "--home", home], { stderr: "inherit" });
for (let i = 0; i < 100; i++) {
  try {
    readFileSync(join(home, "daemon.token"));
    break;
  } catch {
    await Bun.sleep(50);
  }
}
const env = { ...process.env, CHANNELS_HOME: home, KIWI_HOME: home, CLAUDECODE: "1", AI_AGENT: "claude-code_2-1-300_cli" };
const hook = Bun.spawn([bin, "hook", "session-start", "--harness=claude"], { cwd: work, env, stdin: new Blob([JSON.stringify({ session_id: "s1", cwd: work, source: "startup" })]), stdout: "pipe" });
await hook.exited;

// One request on the daemon's socket.
const ask = (verb: string, params: object): Promise<Record<string, unknown>> =>
  new Promise((done, fail) => {
    const token = readFileSync(join(home, "daemon.token"), "utf8").trim();
    const sock = connect(join(home, "daemon.sock"));
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      sock.end();
      done(JSON.parse(buf.slice(0, nl)));
    });
    sock.on("error", fail);
    sock.write(`${JSON.stringify({ id: 1, verb, token, ...params })}\n`);
  });

// Wait for wren's first beacon at the owner.
for (let i = 0; i < 100 && !heard.some((p) => p.from === "wren"); i++) await Bun.sleep(100);
const t = performance.now();
const who = await ask("who", { channel: "main", as: "wren" });
const whoMs = Math.round(performance.now() - t);
const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${proc.pid}/status`, "utf8"))?.[1] ?? 0);
live.abort();
proc.kill();
await proc.exited;
server.stop(true);
rmSync(data, { recursive: true, force: true });

const found = (who.presence ?? {}) as Record<string, { client?: string }>;
const owner = ch.ownerCh.name;
console.log(JSON.stringify({ heard, who: Object.fromEntries(Object.entries(found).map(([k, v]) => [k, v.client])), whoMs, rssKb: rss }, null, 2));
const ok =
  heard.some((p) => p.from === "wren" && p.client === "daemon" && p.sigOk && typeof p.reach === "string") &&
  heard.some((p) => p.from === "wren" && p.query) &&
  found.wren?.client === "daemon" &&
  found[owner]?.client === "tail";
if (!ok) {
  console.error("presence bench failed");
  process.exit(1);
}
process.exit(0);
