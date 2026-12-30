import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isSpawnHarness, spawnHarnessFlag } from "@kiwi/core/spawn-harnesses.ts";
import { SESSION_MARKERS } from "../src/loop/login-argv.ts";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "../test/owner.ts";
import { ownHome } from "../test/kiwi-home.ts";

const [harness, ...rest] = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(name);
  return i < 0 ? undefined : rest[i + 1];
};
if (!harness || !isSpawnHarness(harness)) throw new Error(`usage: bun scripts/e2e-headless.ts ${spawnHarnessFlag()} [--model ID] [--effort LEVEL] [--long] [--keep]`);
const model = flag("--model");
const effort = flag("--effort");
const REPLY_MS = 5 * 60_000;
const LONG_MS = 25 * 60_000;

const made: string[] = [];
const scratch = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `kiwi-e2e-${harness}-${tag}-`));
  made.push(dir);
  return dir;
};
const relayDir = scratch("relay");
let server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: relayDir });
const home = scratch("home");
const work = scratch("work");
const env: Record<string, string> = Object.fromEntries(
  Object.entries(ownHome({ ...process.env, KIWI_HOME: home, KIWI_RELAY: server.url.origin, KIWI_NO_HOOKS: "1" })).flatMap(([k, v]) =>
    v === undefined || (SESSION_MARKERS as readonly string[]).includes(k) || k === "KIWI_CHANNEL" || k === "KIWI_AS" || k === "KIWI_SEAT_TOKEN" ? [] : [[k, v]],
  ),
);

async function kiwi(args: string[]): Promise<string> {
  const p = Bun.spawn(kiwiCmd(args), { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`kiwi ${args.join(" ")} failed: ${out}${err}`);
  return out;
}

function check(what: string, pass: boolean, detail = ""): void {
  if (!pass) throw new Error(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`ok  ${what}`);
}

interface Logged {
  seq?: number;
  from?: string;
  body?: string;
  ev?: { op?: string; session?: string; task?: number };
}

async function logged(): Promise<Logged[]> {
  return (await kiwi(["log", "--all", "--json", "-n", "500"])).split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l) as Logged];
    } catch {
      // A line that isn't a message: nothing to read.
      return [];
    }
  });
}

async function replyFrom(handle: string, after: number, word: RegExp, wait = REPLY_MS): Promise<string | null> {
  const until = Date.now() + wait;
  while (Date.now() < until) {
    const said = (await kiwi(["log", "--json"]))
      .split("\n")
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as { seq?: number; from?: string; body?: string }];
        } catch {
          // A line that isn't a message: nothing to read.
          return [];
        }
      })
      .find((m) => m.from === handle && (m.seq ?? 0) > after && word.test(m.body ?? ""));
    if (said) return said.body ?? "";
    await Bun.sleep(3_000);
  }
  return null;
}

const runnerPids = (handle: string): number[] => {
  const p = Bun.spawnSync(["pgrep", "-f", `run --harness ${harness} .*--as ${handle}`]);
  return p.stdout.toString().split("\n").filter(Boolean).map(Number);
};

const logOf = (handle: string): string => {
  const file = join(home, "agents", "logs", `${handle}.log`);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

let handle = "";
let passed = false;
try {
  const code = /join code: (\S+)/.exec(await kiwi(["create", "e2e", "--as", "lead", "--open"]))?.[1];
  check("a channel on a private relay", !!code);
  handle = `${harness}-e2e`;
  const started = await kiwi([
    "spawn",
    "--code",
    code!,
    "--as",
    handle,
    "--folder",
    work,
    "--harness",
    harness,
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    "--json",
  ]);
  const joinBy = Date.now() + 180_000;
  let members = "";
  while (Date.now() < joinBy) {
    const request = /(\d{3}-\d{3})/.exec(await kiwi(["--as", "human", "requests"]))?.[1];
    if (request) await kiwi(["--as", "human", "approve", request, "--yes"]);
    members = await kiwi(["query", "select name from members"]);
    if (members.includes(`"${handle}"`)) break;
    await Bun.sleep(2_000);
  }
  check(`kiwi spawn starts ${harness} the way the app does, and it joins`, members.includes(`"${handle}"`), started + logOf(handle).slice(-2000));

  const asked = /#(\d+)/.exec(await kiwi(["send", `@${handle} reply to this message with kiwi reply, saying only the word pong`]))?.[1];
  const first = await replyFrom(handle, Number(asked ?? 0), /pong/i);
  check(`${harness} is woken by a message and answers in the channel`, first !== null, logOf(handle).slice(-3000));
  const session = new RegExp(`${harness}: session (\\S+)`).exec(logOf(handle))?.[1];
  check("its session is recorded", !!session);
  const runsOn = new RegExp(`${harness}: session \\S+ \\((\\S+)\\)`).exec(logOf(handle))?.[1];
  check(`it runs a model picked from the catalog (${runsOn ?? "none"})`, !!runsOn && (!model || runsOn === model));

  for (const pid of runnerPids(handle)) process.kill(pid, "SIGTERM");
  const down = Date.now() + 30_000;
  while (runnerPids(handle).length && Date.now() < down) await Bun.sleep(500);
  check("its runner stops", !runnerPids(handle).length);
  const revived = await kiwi(["run", "--revive"]);
  const back = Date.now() + 60_000;
  while (!logOf(handle).includes(`resuming session ${session}`) && Date.now() < back) await Bun.sleep(1_000);
  check("kiwi run --revive brings it back, resuming its session", logOf(handle).includes(`resuming session ${session}`), revived + logOf(handle).slice(-2000));

  const again = /#(\d+)/.exec(await kiwi(["send", `@${handle} which single word did you reply with before? Answer with kiwi reply, saying only that word`]))?.[1];
  const second = await replyFrom(handle, Number(again ?? 0), /pong/i);
  check("after the restart it still remembers the conversation", second !== null, logOf(handle).slice(-3000));

  let turns: Logged[] = [];
  const turnsBy = Date.now() + 60_000;
  while (Date.now() < turnsBy) {
    turns = (await logged()).filter((m) => m.from === handle && m.ev?.op === "turn");
    if (turns.length >= 2) break;
    await Bun.sleep(2_000);
  }
  check(`each turn is recorded with its session (${turns.length})`, turns.length >= 2 && turns.every((t) => !!t.ev?.session), JSON.stringify(turns.slice(-3)));

  const status = JSON.parse(await kiwi(["status", "--json"])) as { members?: { name: string; reach?: string }[] };
  const reach = status.members?.find((m) => m.name === handle)?.reach;
  check(`its seat shows how it's reached (${reach ?? "none"})`, reach === "running", JSON.stringify(status.members));

  const wish = /#(\d+)/.exec(await kiwi(["--as", "human", "send", "a task please: say pong in its thread"]))?.[1];
  const task = /added (T\d+)/.exec(await kiwi(["task", "add", "Say pong in this task's thread", "--ask", String(wish), "--owner", handle, "--then", "none", "--force"]))?.[1];
  const told = /#(\d+)/.exec(await kiwi(["send", `@${handle} run kiwi task start ${task}, then kiwi send --to ${task} "pong", then kiwi task done ${task}`]))?.[1];
  const finishBy = Date.now() + REPLY_MS;
  let shown = "";
  while (Date.now() < finishBy) {
    shown = await kiwi(["task", "show", task!]);
    if (/status: done/.test(shown)) break;
    await Bun.sleep(3_000);
  }
  check(`it works a task to done (${task}, asked in #${told})`, /status: done/.test(shown), shown + logOf(handle).slice(-2000));
  const outcomes = JSON.parse(await kiwi(["task", "outcomes", "--json"])) as { outcomes: { task: number; harness?: string }[] };
  const outcome = outcomes.outcomes.find((o) => `T${o.task}` === task);
  check(`the finished task records its outcome (${outcome?.harness ?? "no harness"})`, !!outcome?.harness, JSON.stringify(outcomes));

  const port = Number(server.url.port);
  server.stop(true);
  await Bun.sleep(5_000);
  server = startRelay({ port, hostname: "127.0.0.1", dataDir: relayDir });
  const after = /#(\d+)/.exec(await kiwi(["send", `@${handle} the relay went away and came back. Reply with kiwi reply, saying only the word back`]))?.[1];
  check("after the relay drops and comes back it still answers", (await replyFrom(handle, Number(after ?? 0), /back/i)) !== null, logOf(handle).slice(-2000));

  if (rest.includes("--long")) {
    const long = /#(\d+)/.exec(
      await kiwi([
        "send",
        `@${handle} run the shell command \`sleep 900 && echo slept\` in the foreground, waiting for it with a tool timeout of 20 minutes, then reply with kiwi reply saying only the word slept`,
      ]),
    )?.[1];
    const slept = await replyFrom(handle, Number(long ?? 0), /slept/i, LONG_MS);
    check("a 15-minute command runs to its end without the watchdog cutting it", slept !== null && !/hung|restarting/i.test(logOf(handle)), logOf(handle).slice(-3000));
  }

  await kiwi(["run", "--stop", "--code", code!, "--as", handle]);
  const stopBy = Date.now() + 30_000;
  while (runnerPids(handle).length && Date.now() < stopBy) await Bun.sleep(500);
  check("kiwi run --stop stops it", !runnerPids(handle).length);
  await kiwi(["run", "--revive"]);
  await Bun.sleep(10_000);
  check("--stop sticks: kiwi run --revive leaves it stopped", !runnerPids(handle).length, logOf(handle).slice(-1500));
  passed = true;
  console.log(`${harness} headless e2e passed`);
} finally {
  if (handle) for (const pid of runnerPids(handle)) process.kill(pid, "SIGTERM");
  await Bun.sleep(2_000);
  const daemons = Bun.spawnSync(["lsof", "-t", "-a", "-d", "cwd", "+D", home]).stdout.toString().split("\n").filter(Boolean).map(Number);
  for (const pid of daemons) process.kill(pid, "SIGTERM");
  server.stop(true);
  if (passed && !rest.includes("--keep")) for (const dir of made) rmSync(dir, { recursive: true, force: true });
  else console.log(`kept for a look: ${made.join(" ")}`);
}
