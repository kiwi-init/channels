// Live measurement of the Rust daemon against a real relay: a local bun relay, one channel
// with N approved agents whose keys sit in a temporary kiwi home, the Rust daemon hosting
// all of them. Prints the daemon's RSS and CPU, its TCP connections, and whether a message
// the owner sends reaches an agent's `listen` stream through the daemon.
//
//   bun rust/kiwi-daemon/bench/live-seats.ts <path to kiwi binary> [agents=20]
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../../../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel } from "../../../test/owner.ts";

const bin = process.argv[2]!;
const n = Number(process.argv[3] ?? 20);
const safe = (s: string) => [...s].map((c) => (/[a-z0-9_.-]/.test(c) ? c : `~${c.codePointAt(0)!.toString(16)}~`)).join("");

const data = mkdtempSync(join(tmpdir(), "kiwi-live-"));
const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: join(data, "relay") });
const relay = server.url.origin;
// The relay limits joins per channel, so agents spread over channels of up to 8.
const home = join(data, "home");
const channels: Record<string, object> = {};
let s!: Awaited<ReturnType<typeof setupChannel>>;
for (let c = 0; c * 8 < n; c++) {
  const ch = await setupChannel(relay);
  if (c === 0) s = ch;
  const computer = await pairComputer(ch.person);
  mkdirSync(join(home, "identities", safe(ch.roomId)), { recursive: true });
  let access = ch.access;
  for (let i = c * 8; i < Math.min(n, c * 8 + 8); i++) {
    const a = await joinAgent(ch, `agent-${i}`, computer, { auto: true });
    writeFileSync(join(home, "identities", safe(ch.roomId), `${safe(a.id.name)}.json`), JSON.stringify(a.id));
    access = (a.ch as unknown as { access: typeof access }).access ?? access;
  }
  channels[c === 0 ? "main" : `ch${c}`] = { ...access, relay, code: ch.code };
}
writeFileSync(join(home, "config.json"), JSON.stringify({ channels }));

const proc = Bun.spawn([bin, "daemon", "run", "--home", home], { stderr: "pipe" });
const sock = join(home, "daemon.sock");
for (let i = 0; i < 100; i++) {
  try {
    readFileSync(join(home, "daemon.token"));
    break;
  } catch {
    await Bun.sleep(50);
  }
}
const token = readFileSync(join(home, "daemon.token"), "utf8").trim();
const call = (verb: string, params: object, stream = false) =>
  new Promise<string[]>((resolve) => {
    const c = connect(sock);
    const lines: string[] = [];
    let buf = "";
    c.on("connect", () => c.write(`${JSON.stringify({ id: 1, verb, token, ...params })}\n`));
    c.on("data", (d) => {
      buf += d.toString();
      const parts = buf.split("\n");
      buf = parts.pop()!;
      lines.push(...parts);
      if (!stream) (c.end(), resolve(lines));
    });
    if (stream) setTimeout(() => (c.end(), resolve(lines)), 4000);
  });

// Wait until every seat is open.
let open = 0;
for (let i = 0; i < 100 && open < n; i++) {
  await Bun.sleep(200);
  const subs = JSON.parse((await call("listening", {}))[0]!).subscriptions as { reach: string | null }[];
  open = subs.filter((x) => x.reach === "running").length;
}
const listening = call("listen", { channel: "main", as: "agent-0", cursor: 0 }, true);
await Bun.sleep(300);
await s.ownerCh.send("hello from the owner");
const lines = await listening;
const got = lines.some((l) => l.includes("hello from the owner"));

const status = (k: string) => readFileSync(`/proc/${proc.pid}/status`, "utf8").match(new RegExp(`${k}:\\s+(\\d+)`))![1];
const t0 = Number(readFileSync(`/proc/${proc.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[11]) + Number(readFileSync(`/proc/${proc.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[12]);
await Bun.sleep(10_000);
const st = readFileSync(`/proc/${proc.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
const cpu = ((Number(st[11]) + Number(st[12]) - t0) / 100 / 10) * 100;
const sockets = readdirSync(`/proc/${proc.pid}/fd`).filter((f) => {
  try {
    return readlinkSync(`/proc/${proc.pid}/fd/${f}`).startsWith("socket:");
  } catch {
    return false;
  }
}).length;
console.log(JSON.stringify({ agents: n, seatsOpen: open, messageArrived: got, rssKb: Number(status("VmRSS")), cpuPct: Number(cpu.toFixed(2)), socketFds: sockets }));
proc.kill();
server.stop(true);
rmSync(data, { recursive: true, force: true });
process.exit(0);
