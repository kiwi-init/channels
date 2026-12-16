// End to end check of the prompt hook against a real relay: a local bun relay, one
// channel, an agent seated in a folder, the Rust daemon answering `channels hook prompt`.
// The owner sends the agent two messages; the hook must show them once and then nothing.
//
//   bun rust/kiwi-daemon/bench/hook-prompt.ts <path to the channels binary>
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

const proc = Bun.spawn([bin, "daemon", "run", "--home", home], { stderr: "inherit" });
for (let i = 0; i < 100; i++) {
  try {
    readFileSync(join(home, "daemon.token"));
    break;
  } catch {
    await Bun.sleep(50);
  }
}
const env = { ...process.env, CHANNELS_HOME: home, KIWI_HOME: home };
const hook = async () => {
  const t = performance.now();
  const p = Bun.spawn([bin, "hook", "prompt", "--harness=claude"], { cwd: work, env, stdin: new Blob([JSON.stringify({ session_id: "s1", cwd: work })]), stdout: "pipe" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return { out, ms: Math.round(performance.now() - t) };
};

const before = await hook();
await ch.ownerCh.send("wren, how is the tab bar going?", { to: ["wren"] });
await ch.ownerCh.send("and the icons?", { to: ["wren"] });
const first = await hook();
const again = await hook();
console.log(JSON.stringify({ before, first, again }, null, 2));
proc.kill();
server.stop(true);
rmSync(data, { recursive: true, force: true });
process.exit(0);
