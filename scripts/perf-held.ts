import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { AgentSession } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { daemonSock } from "../src/daemon/protocol.ts";
import { stopDaemon } from "../src/daemon/rpc.ts";
import { startLocalRelay } from "./local-relay.ts";
import { approveSpec, firstRun, letIn, newChannel, view, writeBlock } from "./perf-ui.ts";
import { harnessDist } from "./ui-harness.ts";
import { cliIn, say, SEEDED, seedChannel, TEXTS } from "./perf-seed.ts";
import { pageErrors } from "./page-errors.ts";

const AGENTS = Number(process.env.PERF_AGENTS ?? 6);
const TASKS = Number(process.env.PERF_TASKS ?? 120);
const MESSAGES = Number(process.env.PERF_MESSAGES ?? 800);
const TASK_NOTES = Number(process.env.PERF_TASK_NOTES ?? 7);
const POSTS = Number(process.env.PERF_POSTS ?? 40);
const OUT = process.argv[2];
if (!OUT) throw new Error("usage: bun scripts/perf-held.ts <out dir>");
mkdirSync(OUT, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "kiwi-perf-held-"));
const cli = cliIn(join(data, "cli"), "scale");
mkdirSync(join(data, "relay"));
process.env.KIWI_HOME = cli.home;
const { kiwi } = cli;
const log = (...xs: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...xs);
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const { relay, port } = await startLocalRelay(join(data, "relay"), harnessDist(), { rateLimits: false });
const BASE = `http://localhost:${port}/`;
const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const agents = Array.from({ length: AGENTS }, (_, i) => `agent${i}`);
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await pageErrors(page, (e) => log(`page error: ${e}`), { observers: false });
  const cdp = await context.newCDPSession(page);
  const used = async (): Promise<number> => {
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize } = (await cdp.send("Runtime.getHeapUsage")) as { usedSize: number };
    return Math.round((usedSize / 1048576) * 10) / 10;
  };
  await page.goto(BASE);
  await page.getByRole("button", { name: "continue", exact: true }).waitFor();
  await firstRun(page, "Jonatas");
  const code = await newChannel(page, "scale");
  let joined = 0;
  const joining = Promise.all(agents.map((agent) => kiwi(["join", code, "scale", "--as", agent, "--model", "claude-opus-5-5", "--relay", BASE]).then(() => void joined++)));
  await letIn(page, () => joined < AGENTS);
  await joining;
  log(`${AGENTS} agents in`, await used());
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
  log("seeded", await used());
  await cdp.send("HeapProfiler.startSampling", { samplingInterval: 16384 });
  await page.reload();
  await page.getByText(SEEDED).filter({ visible: true }).first().waitFor({ timeout: 60000 });
  await later(8000);
  const heldMB = await used();
  const held = await cdp.send("HeapProfiler.getSamplingProfile");
  await cdp.send("HeapProfiler.stopSampling");
  writeFileSync(join(OUT, "held.json"), JSON.stringify(held));
  log("held after reload", heldMB);

  await cdp.send("HeapProfiler.startSampling", { samplingInterval: 8192, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
  for (let n = 0; n < POSTS; n++) {
    await say(seats[n % seats.length]!, `S${n}: ${TEXTS[n % TEXTS.length]}`, n % 5 === 0 && tasks.length ? tasks[n % tasks.length] : undefined);
    await later(700);
  }
  await later(3000);
  const churn = await cdp.send("HeapProfiler.getSamplingProfile");
  await cdp.send("HeapProfiler.stopSampling");
  writeFileSync(join(OUT, "churn.json"), JSON.stringify(churn));
  log("after posts", await used());

  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
  await cdp.send("Profiler.start");
  for (let n = 0; n < 12; n++) {
    await say(seats[n % seats.length]!, `C${n}: ${TEXTS[n % TEXTS.length]}`);
    await later(700);
  }
  await later(1500);
  const cpu = await cdp.send("Profiler.stop");
  writeFileSync(join(OUT, "cpu.json"), JSON.stringify(cpu));
  writeFileSync(join(OUT, "meta.json"), JSON.stringify({ agents: AGENTS, tasks: TASKS, messages: MESSAGES, taskNotes: TASK_NOTES, posts: POSTS, cpuPosts: 12, heldMB }));
  log("done");
} finally {
  await browser.close();
  cli.stop();
  await stopDaemon(daemonSock(cli.home));
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
