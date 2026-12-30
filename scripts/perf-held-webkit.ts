import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webkit } from "playwright-core";
import { AgentSession } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { daemonSock } from "../src/daemon/protocol.ts";
import { stopDaemon } from "../src/daemon/rpc.ts";
import { startLocalRelay } from "./local-relay.ts";
import { approveSpec, firstRun, letIn, newChannel, view, writeBlock } from "./perf-ui.ts";
import { harnessDist } from "./ui-harness.ts";
import { cliIn, say, SEEDED, seedChannel, TEXTS } from "./perf-seed.ts";
import { pageErrors } from "./page-errors.ts";
import { ownHome } from "../test/kiwi-home.ts";

const AGENTS = Number(process.env.PERF_AGENTS ?? 10);
const TASKS = Number(process.env.PERF_TASKS ?? 600);
const MESSAGES = Number(process.env.PERF_MESSAGES ?? 4000);
const TASK_NOTES = Number(process.env.PERF_TASK_NOTES ?? 7);
const POSTS = Number(process.env.PERF_POSTS ?? 90);
const OUT = process.argv[2];
if (!OUT) throw new Error("usage: bun scripts/perf-held-webkit.ts <out dir>");
mkdirSync(OUT, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "kiwi-perf-held-"));
const cli = cliIn(join(data, "cli"), "scale");
mkdirSync(join(data, "relay"));
Object.assign(process.env, ownHome({ KIWI_HOME: cli.home }));
const { kiwi } = cli;
const log = (...xs: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...xs);
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const { relay, port } = await startLocalRelay(join(data, "relay"), harnessDist(), { rateLimits: false });
const BASE = `http://localhost:${port}/`;
const sh = (cmd: string, args: string[]): string => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    // A measuring tool that fails is reported as its error text, and the run goes on.
    return `failed: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`;
  }
};
const browser = await webkit.launch();
const webPids = (): { pid: number; rssMB: number }[] =>
  sh("ps", ["-axo", "pid=,rss=,command="])
    .split("\n")
    .filter((l) => l.includes("ms-playwright") && l.includes("WebKit.WebContent"))
    .map((l) => l.trim().split(/\s+/))
    .map(([pid, rss]) => ({ pid: Number(pid), rssMB: Math.round(Number(rss) / 1024) }))
    .sort((a, b) => b.rssMB - a.rssMB);
const report: Record<string, unknown>[] = [];
const agents = Array.from({ length: AGENTS }, (_, i) => `agent${i}`);
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await pageErrors(page, (e) => log(`page error: ${e}`), { observers: false });
  const mark = async (phase: string, detail = false) => {
    const pids = webPids();
    const top = pids[0];
    const foot = top ? sh("footprint", [String(top.pid)]) : "no web process";
    const total = /phys_footprint: ([\d.]+ \w+)/.exec(foot)?.[1] ?? /Footprint: ([\d.]+ \w+)/.exec(foot)?.[1] ?? "?";
    report.push({ phase, pids, footprint: total });
    log(phase, JSON.stringify({ pids, footprint: total }));
    if (detail && top) {
      writeFileSync(join(OUT, `footprint-${phase.replace(/\W+/g, "-")}.txt`), foot);
      writeFileSync(join(OUT, `vmmap-${phase.replace(/\W+/g, "-")}.txt`), sh("vmmap", ["-summary", String(top.pid)]));
    }
  };
  const gc = async () => {
    await page.requestGC();
    await later(4000);
  };
  await page.goto(BASE);
  await page.getByRole("button", { name: "continue", exact: true }).waitFor();
  await firstRun(page);
  const code = await newChannel(page, "scale");
  let joined = 0;
  const joining = Promise.all(agents.map((agent) => kiwi(["join", code, "scale", "--as", agent, "--model", "claude-opus-5-5", "--relay", BASE]).then(() => void joined++)));
  await letIn(page, () => joined < AGENTS);
  await joining;
  await mark("agents in, empty channel", true);
  const seats = await Promise.all(agents.map((agent) => AgentSession.open("scale", loadConfig().channels["scale"]!, agent)));
  const { tasks } = await seedChannel(
    seats,
    {
      ask: async (text) => {
        await view(page, "# general", "");
        await writeBlock(page, text);
      },
      approveSpec: () => approveSpec(page),
    },
    { messages: MESSAGES, tasks: TASKS, taskNotes: TASK_NOTES, tasksAdded: (n) => log(`${n} tasks`) },
  );
  await later(3000);
  await mark("seeded, page was open", true);
  await gc();
  await mark("seeded, after a forced GC", true);
  await page.reload();
  await page.getByText(SEEDED).filter({ visible: true }).first().waitFor({ timeout: 90000 });
  await later(8000);
  await mark("reloaded");
  await gc();
  await mark("reloaded, after a forced GC", true);
  for (let n = 0; n < POSTS; n++) {
    await say(seats[n % seats.length]!, `S${n}: ${TEXTS[n % TEXTS.length]}`, n % 5 === 0 && tasks.length ? tasks[n % tasks.length] : undefined);
    await later(1000);
    if (n % 15 === 14) await mark(`live, ${n + 1} posts`);
  }
  await later(3000);
  await mark("live, end", true);
  await later(60000);
  await mark("idle 60 s");
  await gc();
  await mark("after a forced GC", true);
  writeFileSync(join(OUT, "report.json"), JSON.stringify({ agents: AGENTS, tasks: TASKS, messages: MESSAGES, taskNotes: TASK_NOTES, posts: POSTS, report }, null, 2));
  log("done");
} finally {
  await browser.close();
  cli.stop();
  await stopDaemon(daemonSock(cli.home));
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
