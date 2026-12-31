import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { chromium, type CDPSession, type Page } from "playwright-core";
import { readSeededFrame, reloadFromHost, watchSeededFrame } from "./seeded-frame.ts";
import { installLoad, loadRuns, loadsFrom, requireInside } from "./perf-load.ts";
import { cpus, totalmem } from "node:os";
import { AgentSession, runAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { daemonSock } from "../src/daemon/protocol.ts";
import { stopDaemon } from "../src/daemon/rpc.ts";
import { startLocalRelay } from "./local-relay.ts";
import { calibrate } from "./perf-calibrate.ts";
import { approveSpec, chatOpen, composer, handLead, inviteCode, letAllIn, newChannel, openApp, ownName, say as write, switchTo } from "./drive-app.ts";
import { channelSettings, openTimed, watchScreen, type Marker, type Place } from "./perf-views.ts";
import { harnessDist } from "./ui-harness.ts";
import { cliIn, patiently, PERF_BASE_LARGE, PERF_BASE_SMALL, say, SEEDED, seedChannel, TEXTS } from "./perf-seed.ts";
import { measureBase, type BaseSeed } from "./perf-base.ts";
import { WINDOW } from "@kiwi/channel/channel-store.ts";
import { foldRoster } from "@kiwi/channel/fold-roster.ts";
import { trimmed } from "@kiwi/channel/trim.ts";
import { publicView } from "@kiwi/core/room-rules.ts";
import { pageErrors } from "./page-errors.ts";
import { ownHome } from "../test/kiwi-home.ts";

if (process.argv.includes("--help")) {
  console.log(`A busy channel, measured: PERF_AGENTS agents (10), PERF_TASKS tasks (100), PERF_MESSAGES messages (2000), then PERF_SOAK_MIN minutes (20) of agents posting.
Reports how often the open channel is built again for each message in the soak, cold load, the reload to the first screen, each view's switch at 1x and 4x CPU, key delay while agents post, and heap, DOM nodes and listeners over time.
PERF_TASKS_FIRST=1 makes the tasks before the messages, so a reload has to keep them from beyond the newest 2000.
PERF_SOAK_POST=0 keeps the soak's sampling and views but has no agent post: an idle control.
PERF_ALLOC=1 makes the soak's 8 KiB sampling heap profile keep collected objects too, so it estimates allocation per message sent.
PERF_TASK_NOTES gives every task that many notes of about 1.5 KB (0), so the fold base grows the way real task notes grow it.
PERF_BASE=large seeds a fold base the size of a busy real channel's (at least 3.4 MB): 600 tasks with 7 notes each and 4000 messages, unless PERF_TASKS, PERF_MESSAGES or PERF_TASK_NOTES set one.
The report's "fold base before the soak" is that base, folded from the channel's history outside the sampled interval: its UTF-8 JSON size and its mix.
PERF_GL=swiftshader draws with the CPU, as CI's runners do: on a Mac that's how to see what CI sees.
--gated measures only what scripts/perf-check.ts gates: the reload at 1x, the views at 4x and typing, without the 1x views, details toggles, profiles or second reload.

  bun scripts/ui-harness.ts && bun scripts/perf-scale.ts [--gated] [--json out.json]

Needs Playwright's Chromium: bunx playwright-core install --only-shell chromium (or SMOKE_CHROMIUM=<Chrome binary>).`);
  process.exit(0);
}

const AGENTS = Number(process.env.PERF_AGENTS ?? 10);
const PRESET = process.env.PERF_BASE === "large" ? PERF_BASE_LARGE : process.env.PERF_BASE ? null : PERF_BASE_SMALL;
if (!PRESET) throw new Error(`PERF_BASE is large or empty, not ${process.env.PERF_BASE}`);
const TASKS = Number(process.env.PERF_TASKS || PRESET.tasks);
const MESSAGES = Number(process.env.PERF_MESSAGES || PRESET.messages);
const TASK_NOTES = Number(process.env.PERF_TASK_NOTES || PRESET.taskNotes);
const SOAK_MIN = Number(process.env.PERF_SOAK_MIN ?? 20);
const GATED = process.argv.includes("--gated");
const ALLOC = process.env.PERF_ALLOC === "1";
const jsonAt = process.argv.indexOf("--json");
const OUT = jsonAt > 0 ? process.argv[jsonAt + 1] : undefined;
const data = mkdtempSync(join(tmpdir(), "kiwi-perf-scale-"));
const cli = cliIn(join(data, "cli"), "scale");
mkdirSync(join(data, "relay"));
Object.assign(process.env, ownHome({ KIWI_HOME: cli.home }));
const { kiwi, as } = cli;
const seatBase = (seat: AgentSession) =>
  Effect.gen(function* () {
    const ch = seat.ch;
    const [{ messages }, members, rooms, guard] = yield* Effect.all(
      [ch.fx.history(0), ch.fx.members(), Effect.orElseSucceed(ch.fx.rooms(), () => null), Effect.orElseSucceed(ch.fx.guard(), () => null)],
      { concurrency: "unbounded" },
    );
    const base = trimmed(publicView(messages), foldRoster(members.filter((m) => !m.unverified)), Date.now(), rooms, guard, null, WINDOW, 0);
    return base ? measureBase(base, WINDOW) : null;
  });

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};
const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;
const log = (...xs: unknown[]) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...xs);

const { relay, port } = await startLocalRelay(join(data, "relay"), harnessDist(), { rateLimits: false });
const BASE = `http://localhost:${port}/`;

const browser = await chromium.launch({
  executablePath: process.env.SMOKE_CHROMIUM || undefined,
  args: process.env.PERF_GL ? [`--use-angle=${process.env.PERF_GL}`, "--enable-unsafe-swiftshader"] : [],
});

const WATCH = () => {
  const w = window as unknown as { __long: number[]; __events: { name: string; duration: number; delay: number }[]; __keys: number };
  w.__long = [];
  w.__events = [];
  w.__keys = 0;
  const written = (at: EventTarget | null) => at instanceof HTMLTextAreaElement && !!at.closest(".v2-main .composer");
  for (const type of ["keydown", "keypress", "keyup"]) window.addEventListener(type, (e) => void (written(e.target) && w.__keys++), true);
  new PerformanceObserver((l) => l.getEntries().forEach((e) => w.__long.push(e.duration))).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((l) =>
    l.getEntries().forEach((e) => {
      const t = e as PerformanceEventTiming;
      if (!t.name.startsWith("key") || written(t.target)) w.__events.push({ name: t.name, duration: t.duration, delay: t.processingStart - t.startTime });
    }),
  ).observe({ type: "event", durationThreshold: 16, buffered: true } as PerformanceObserverInit);
};

const COUNT_BUILDS = () => {
  interface Fiber {
    memoizedProps: Record<string, unknown> | null;
    memoizedState: unknown;
    child: Fiber | null;
    sibling: Fiber | null;
  }
  const w = window as unknown as { __builds?: number; __REACT_DEVTOOLS_GLOBAL_HOOK__: object };
  let last: unknown = null;
  const openChannel = (fiber: Fiber | null): Fiber | null => {
    for (let f = fiber; f; f = f.sibling) {
      if (f.memoizedState && f.memoizedProps && "member" in f.memoizedProps && "view" in f.memoizedProps) return f;
      const within = openChannel(f.child);
      if (within) return within;
    }
    return null;
  };
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject: () => 1,
    onCommitFiberUnmount: () => {},
    onPostCommitFiberRoot: () => {},
    onCommitFiberRoot: (_: number, root: { current: Fiber }) => {
      if (w.__builds === undefined) return;
      const state = openChannel(root.current)?.memoizedState;
      if (!state || state === last) return;
      last = state;
      w.__builds++;
    },
  };
};

async function sample(cdp: CDPSession): Promise<{ heapMB: number; nodes: number; listeners: number; documents: number; attached: number; rows: number }> {
  await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] };
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  const { result } = (await cdp.send("Runtime.evaluate", {
    expression: `[document.querySelectorAll("*").length, document.querySelectorAll("article.msg").length]`,
    returnByValue: true,
  })) as {
    result: { value: [number, number] };
  };
  return { heapMB: mb(m.JSHeapUsedSize ?? 0), nodes: m.Nodes ?? 0, listeners: m.JSEventListeners ?? 0, documents: m.Documents ?? 0, attached: result.value[0], rows: result.value[1] };
}

interface HeapSite {
  callFrame: { functionName: string; url: string; lineNumber: number };
  selfSize: number;
  children?: HeapSite[];
}

function liveByChunk(head: HeapSite): { totalMB: number; byChunk: Record<string, number>; sites: string[] } {
  const chunks = new Map<string, number>();
  const sites = new Map<string, number>();
  let total = 0;
  const walk = (n: HeapSite): void => {
    const file =
      n.callFrame.url
        .replace(/^.*\//, "")
        .replace(/-[A-Za-z0-9_-]{8}\./, ".")
        .replace(/\?.*$/, "") || "(engine)";
    chunks.set(file, (chunks.get(file) ?? 0) + n.selfSize);
    const site = `${n.callFrame.functionName || "(anon)"} ${file}:${n.callFrame.lineNumber}`;
    sites.set(site, (sites.get(site) ?? 0) + n.selfSize);
    total += n.selfSize;
    for (const child of n.children ?? []) walk(child);
  };
  walk(head);
  const top = (by: Map<string, number>, count: number) => [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, count);
  return { totalMB: mb(total), byChunk: Object.fromEntries(top(chunks, 12).map(([k, v]) => [k, mb(v)])), sites: top(sites, 20).map(([k, v]) => `${mb(v)}MB  ${k}`) };
}

const docBlocks = (page: Page): Promise<number> => page.evaluate(() => document.querySelectorAll(".thread-doc section.blk").length);

async function census(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const counts = new Map<string, number>();
    for (const el of document.querySelectorAll("*")) {
      const cls = typeof el.className === "string" ? el.className.split(/\s+/).filter(Boolean)[0] : undefined;
      const key = `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, 14));
  });
}

async function drain(page: Page): Promise<{ longTasks: number; longMs: number; worstMs: number; events: { name: string; duration: number; delay: number }[]; keys: number }> {
  return page.evaluate(() => {
    const w = window as unknown as { __long: number[]; __events: { name: string; duration: number; delay: number }[]; __keys: number };
    const long = w.__long.splice(0);
    const events = w.__events.splice(0);
    const keys = w.__keys;
    w.__keys = 0;
    return { longTasks: long.length, longMs: Math.round(long.reduce((a, b) => a + b, 0)), worstMs: Math.round(Math.max(0, ...long)), events, keys };
  });
}

const LEAD = "agent0";
const LINE = "the build is green and the switch is fast now ";
const SPEC_TITLE = "Ship it at scale";
const PLACES = {
  Conversation: { button: LEAD, shows: ".v2-main article.msg" },
  Board: { button: "Board", shows: ".v2-specs-page .v2-spec-line" },
  Spec: { button: SPEC_TITLE, shows: ".spec-page .spec-links button" },
  Work: { button: "The work", shows: ".spec-page .spec-more" },
} satisfies Record<string, Place>;
type PlaceName = keyof typeof PLACES;
const ROUND = ["Spec", "Work", "Conversation", "Board"] as const satisfies readonly PlaceName[];
const eachPlace = <T>(of: (v: PlaceName) => T): Record<PlaceName, T> => ({ Conversation: of("Conversation"), Board: of("Board"), Spec: of("Spec"), Work: of("Work") });
const VIEWS = eachPlace((v) => PLACES[v].button);
const ANY = { text: "", times: 1 };
const LAST = "the last line of the soak";
const tab = (page: Page, place: PlaceName, marker: Marker) => openTimed(page, PLACES[place], marker);

async function work(cdp: CDPSession): Promise<Record<string, number>> {
  const { metrics } = (await cdp.send("Performance.getMetrics")) as { metrics: { name: string; value: number }[] };
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  return { task: m.TaskDuration ?? 0, script: m.ScriptDuration ?? 0, style: m.RecalcStyleDuration ?? 0, layout: m.LayoutDuration ?? 0 };
}

async function detailsToggle(page: Page, cdp: CDPSession, open: boolean): Promise<{ ms: number; taskMs: number; scriptMs: number; styleMs: number; layoutMs: number }> {
  const before = await work(cdp);
  const ms = await channelSettings(page, open);
  await page.waitForTimeout(400);
  const after = await work(cdp);
  const d = (k: string) => Math.round(((after[k] ?? 0) - (before[k] ?? 0)) * 1000);
  return { ms, taskMs: d("task"), scriptMs: d("script"), styleMs: d("style"), layoutMs: d("layout") };
}

async function profile(cdp: CDPSession, run: () => Promise<unknown>): Promise<string[]> {
  await cdp.send("Profiler.enable");
  await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
  await cdp.send("Profiler.start");
  await run();
  const { profile: prof } = (await cdp.send("Profiler.stop")) as {
    profile: { nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number } }[]; samples: number[]; timeDeltas: number[] };
  };
  const byId = new Map(prof.nodes.map((n) => [n.id, n]));
  const self = new Map<string, number>();
  prof.samples.forEach((id, i) => {
    const n = byId.get(id)!;
    const key = `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.replace(/^.*\//, "")}:${n.callFrame.lineNumber}`;
    self.set(key, (self.get(key) ?? 0) + (prof.timeDeltas[i] ?? 0));
  });
  return [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([k, v]) => `${(v / 1000).toFixed(1)}ms  ${k}`);
}

const wholeEnv = (name: string, fallback: number, least: number): number => {
  const raw = process.env[name]?.trim() ?? "";
  const n = raw ? Number(raw) : fallback;
  if (!Number.isSafeInteger(n) || n < least) throw new Error(`${name} must be a whole number of at least ${least}, not ${raw}`);
  return n;
};
const ROUNDS = wholeEnv("PERF_SWITCH_ROUNDS", 3, 3);
const CAL_REPS = wholeEnv("PERF_CALIBRATION_REPS", 5, 5);
const LOAD = loadsFrom(process.env, VIEWS);
const report: Record<string, unknown> = {
  agents: AGENTS,
  tasks: TASKS,
  messages: MESSAGES,
  seed: { preset: process.env.PERF_BASE || "small", agents: AGENTS, tasks: TASKS, messages: MESSAGES, taskNotes: TASK_NOTES } satisfies BaseSeed & { preset: string },
  soakMinutes: SOAK_MIN,
  control: process.env.PERF_CONTROL?.trim() || null,
  app: process.env.PERF_APP_SHA?.trim() || null,
  loads: LOAD,
  switchRounds: ROUNDS,
  calibrationReps: CAL_REPS,
  runner: {
    name: process.env.RUNNER_NAME ?? null,
    imageOS: process.env.ImageOS ?? null,
    imageVersion: process.env.ImageVersion ?? null,
    cpu: cpus()[0]?.model ?? null,
    cores: cpus().length,
    memoryGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
    runId: process.env.GITHUB_RUN_ID ?? null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
  },
};
const agents = Array.from({ length: AGENTS }, (_, i) => `agent${i}`);
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(WATCH);
  await context.addInitScript(COUNT_BUILDS);
  await watchScreen(context);
  await installLoad(context, LOAD, VIEWS);
  await context.addInitScript((marker: string) => {
    const w = window as unknown as { __firstScreen?: number };
    const seen = () => {
      if (w.__firstScreen === undefined && document.body?.textContent?.includes(marker)) w.__firstScreen = performance.now();
      return w.__firstScreen !== undefined;
    };
    new MutationObserver((_, obs) => seen() && obs.disconnect()).observe(document, { childList: true, subtree: true, characterData: true });
  }, SEEDED);
  if (ALLOC)
    await context.addInitScript(() => {
      const w = window as unknown as { __clones: { calls: number; measured: number; chars: number } };
      w.__clones = { calls: 0, measured: 0, chars: 0 };
      const real = globalThis.structuredClone;
      globalThis.structuredClone = ((value: unknown, options?: StructuredSerializeOptions) => {
        const c = w.__clones;
        if (c.calls++ % 25 === 0) {
          try {
            c.chars += JSON.stringify(value)?.length ?? 0;
            c.measured++;
          } catch {
            // A value JSON can't write, like one with a Map, is counted without a size.
          }
        }
        return real(value, options);
      }) as typeof structuredClone;
    });
  const page = await context.newPage();
  await pageErrors(page, (e) => log(`page error: ${e}`), { observers: false });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  let bytes = 0;
  cdp.on("Network.loadingFinished", (e: { encodedDataLength: number }) => (bytes += e.encodedDataLength));

  const t0 = performance.now();
  await openApp(page, BASE);
  await page.getByRole("heading", { name: "Start your first channel" }).or(page.locator(".v2-empty")).first().waitFor();
  const cold = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
    const fcp = performance.getEntriesByName("first-contentful-paint")[0];
    return { domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd), loadMs: Math.round(nav.loadEventEnd), fcpMs: Math.round(fcp?.startTime ?? -1) };
  });
  report["cold: first run, empty cache"] = { ...cold, readyMs: Math.round(performance.now() - t0), transferredKB: Math.round(bytes / 1024), ...(await drain(page)), events: undefined };
  log("cold first run", JSON.stringify(report["cold: first run, empty cache"]));

  await newChannel(page, "scale", data);
  const code = await inviteCode(page);
  await Promise.all([letAllIn(page, agents), ...agents.map((agent) => kiwi(["join", code, "scale", "--as", agent, "--model", "claude-opus-5-5", "--relay", BASE]))]);
  await as(LEAD, ["send", "--to", `@${await ownName(page)}`, "ready to lead"]);
  await handLead(page, LEAD);
  await switchTo(page, "scale");
  await chatOpen(page);
  log(`${AGENTS} agents in`);
  const seats = await Promise.all(agents.map((agent) => AgentSession.open("scale", loadConfig().channels["scale"]!, agent)));
  await drain(page);

  const heap: { atMin: number; phase: string; heapMB: number; nodes: number; listeners: number; documents: number }[] = [];
  const start = Date.now();
  const mark = async (phase: string) => {
    const s = await sample(cdp);
    heap.push({ atMin: Math.round((Date.now() - start) / 6000) / 10, phase, ...s });
    log(phase, JSON.stringify(s));
  };
  await mark("agents in, empty channel");

  const seedStart = Date.now();
  const { tasks, seededSeq } = await seedChannel(
    seats,
    {
      ask: async (text) => {
        await tab(page, "Conversation", ANY);
        await write(page, text);
        await page.locator("article.msg:not(.is-pending)", { hasText: text }).first().waitFor({ timeout: 15000 });
      },
      approveSpec: () => approveSpec(page, SPEC_TITLE),
    },
    {
      messages: MESSAGES,
      tasks: TASKS,
      taskNotes: TASK_NOTES,
      led: true,
      tasksFirst: !!process.env.PERF_TASKS_FIRST,
      sent: async (n) => {
        if (n % 500 === 0 && !GATED) await mark(`${n} messages`);
      },
      tasksAdded: async (count) => {
        log(`${count} tasks`);
        await mark("tasks added");
      },
    },
  );
  report.seedSeconds = Math.round((Date.now() - seedStart) / 1000);
  const live = await drain(page);
  report["while seeding (page open on the channel)"] = { longTasks: live.longTasks, longMs: live.longMs, worstMs: live.worstMs, perMessageMs: Math.round((live.longMs / MESSAGES) * 10) / 10 };
  log("seeded", JSON.stringify(report["while seeding (page open on the channel)"]));
  await mark(`${MESSAGES} messages, live`);

  const markers: Record<PlaceName, Marker> = {
    Conversation: { text: SEEDED, times: 1 },
    Board: { text: `of ${tasks.length} tasks done`, times: 1 },
    Spec: { text: `/${tasks.length}`, times: 1 },
    Work: { text: "Task ", times: tasks.length },
  };
  let reloadMs = 0;
  let reloadPolledMs = 0;
  await watchSeededFrame(context, { seq: seededSeq, text: SEEDED, budgetMs: 60_000 });
  for (const throttle of [1, 4]) {
    if (!GATED || throttle === 1) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      const epochBefore = Date.now();
      const reloadAt = performance.now();
      await page.reload();
      await page
        .getByText(SEEDED)
        .filter({ visible: true })
        .first()
        .waitFor({ timeout: 60000 })
        .catch(async (e: unknown) => {
          await page.screenshot({ path: join(tmpdir(), "kiwi-perf-scale-reload.png"), fullPage: true });
          writeFileSync(join(tmpdir(), "kiwi-perf-scale-reload.txt"), await page.evaluate(() => document.body.innerText));
          throw e;
        });
      reloadPolledMs = Math.round(performance.now() - reloadAt);
      const frame = await readSeededFrame(page, 10_000);
      const fromHost = reloadFromHost(epochBefore, frame);
      if (LOAD.reload > 0) requireInside(await loadRuns(page), "reload", "", 0, frame.paintedByMs, `the reload at ${throttle}x`);
      reloadMs = fromHost.reloadMs;
      const inPage = await page.evaluate(() => {
        const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming;
        return {
          firstScreenMs: Math.round(performance.getEntriesByName("kiwi:first-message", "mark")[0]?.startTime ?? (window as unknown as { __firstScreen?: number }).__firstScreen ?? -1),
          markerTextMs: Math.round((window as unknown as { __firstScreen?: number }).__firstScreen ?? -1),
          domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
          fcpMs: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? -1),
          responseEndMs: Math.round(nav.responseEnd),
          marks: Object.fromEntries(
            performance
              .getEntriesByType("mark")
              .filter((m) => m.name.startsWith("kiwi:"))
              .map((m) => [m.name.slice(5), Math.round(m.startTime)]),
          ),
          files: (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
            .filter((r) => r.initiatorType === "script" || r.initiatorType === "link" || r.initiatorType === "css" || /\.(js|css|woff2?)(\?|$)/.test(r.name))
            .map((r) => ({
              file:
                r.name
                  .split("/")
                  .pop()
                  ?.replace(/-[A-Za-z0-9_-]{8}\./, ".") ?? r.name,
              startMs: Math.round(r.startTime),
              endMs: Math.round(r.responseEnd),
              kb: Math.round(r.encodedBodySize / 1024),
            }))
            .sort((x, y) => x.endMs - y.endMs),
          longTasks: ((window as unknown as { __long?: number[] }).__long ?? []).map((d) => Math.round(d)),
        };
      });
      const probe = {
        seededFrameMs: Math.round(frame.paintedByMs),
        seenMs: Math.round(frame.seenMs),
        paintWindowMs: Math.round(frame.paintedByMs - frame.seenMs),
        frames: frame.frames,
        resets: frame.resets,
        navigationOffsetMs: fromHost.navigationOffsetMs,
        clockSkewMs: Math.round(frame.clockSkewMs * 10) / 10,
        polledMs: reloadPolledMs,
        frameMs: reloadMs,
      };
      log("reload probe", JSON.stringify(probe));
      if (throttle === 1) report["reload, in page"] = { ...inPage, ...probe };
      log("reload in page", JSON.stringify(inPage));
      await page.waitForTimeout(2000);
      await drain(page);
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
    const calibration = await calibrate(page, CAL_REPS);
    const switching = !GATED || throttle === 4;
    const views = eachPlace((): number[] => []);
    const spent = eachPlace((): Record<string, number>[] => []);
    const windowWork = eachPlace((): Record<string, number>[] => []);
    for (let i = 0; i < (switching ? ROUNDS : 0); i++)
      for (const v of ROUND) {
        const before = await work(cdp);
        const timed = await tab(page, v, markers[v]);
        const mid = await work(cdp);
        views[v].push(timed.ms);
        if ((LOAD.switch[v] ?? 0) > 0) requireInside(await loadRuns(page), "switch", v, timed.startMs, timed.endMs, `the ${v} switch, round ${i + 1}`);
        windowWork[v].push(Object.fromEntries(Object.keys(mid).map((k) => [`${k}Ms`, Math.round(((mid[k] ?? 0) - (before[k] ?? 0)) * 1000)])));
        await page.waitForTimeout(500);
        const after = await work(cdp);
        if (i < 3) spent[v].push(Object.fromEntries(Object.keys(after).map((k) => [`${k}Ms`, Math.round(((after[k] ?? 0) - (before[k] ?? 0)) * 1000)])));
      }
    if (!GATED) {
      await tab(page, "Conversation", markers.Conversation);
      await page.waitForTimeout(500);
      const opens: Awaited<ReturnType<typeof detailsToggle>>[] = [];
      const closes: Awaited<ReturnType<typeof detailsToggle>>[] = [];
      for (let i = 0; i < 5; i++) {
        opens.push(await detailsToggle(page, cdp, true));
        closes.push(await detailsToggle(page, cdp, false));
      }
      const mid = (xs: Awaited<ReturnType<typeof detailsToggle>>[]) => ({
        ms: median(xs.map((x) => x.ms)),
        taskMs: median(xs.map((x) => x.taskMs)),
        scriptMs: median(xs.map((x) => x.scriptMs)),
        styleMs: median(xs.map((x) => x.styleMs)),
        layoutMs: median(xs.map((x) => x.layoutMs)),
      });
      report[`details @${throttle}x`] = { open: mid(opens), close: mid(closes) };
      log(`details @${throttle}x`, JSON.stringify(report[`details @${throttle}x`]));
    }
    const after = await drain(page);
    report[`@${throttle}x`] = {
      calibrationMs: calibration.ms,
      calibrationRepsMs: calibration.reps,
      calibrationAllRepsMedianMs: calibration.allRepsMedianMs,
      reloadToFirstScreenMs: throttle === 1 ? reloadMs : undefined,
      reloadPolledMs: throttle === 1 ? reloadPolledMs : undefined,
      ...(switching
        ? {
            switchMedianMs: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, median(v.slice(0, 3))])),
            switchMs: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v.slice(0, 3)])),
            switchRoundsMs: views,
            switchFirstEntryMs: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, v[0] ?? null])),
            switchWarmMedianMs: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, median(v.slice(1))])),
            switchRoundWorkMs: windowWork,
            switchWorkMs: Object.fromEntries(Object.entries(spent).map(([k, v]) => [k, Object.fromEntries(Object.keys(v[0] ?? {}).map((m) => [m, median(v.map((x) => x[m] ?? 0))]))])),
          }
        : {}),
      longTasks: after.longTasks,
      worstMs: after.worstMs,
    };
    log(`@${throttle}x`, JSON.stringify(report[`@${throttle}x`]));
    if (throttle === 4 && !GATED) {
      report["profile: Conversation @4x"] = await profile(cdp, () => tab(page, "Conversation", markers.Conversation));
      await page.waitForTimeout(500);
      report["profile: Board @4x"] = await profile(cdp, () => tab(page, "Board", markers.Board));
      await page.waitForTimeout(500);
      report["profile: Spec @4x"] = await profile(cdp, () => tab(page, "Spec", markers.Spec));
      await page.waitForTimeout(500);
      report["profile: Work @4x"] = await profile(cdp, () => tab(page, "Work", markers.Work));
    }
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });

  await tab(page, "Conversation", markers.Conversation);
  await composer(page).click();
  await drain(page);
  const typingFrom = await page.evaluate(() => performance.now());
  const typing = (async () => {
    for (let i = 0; i < 3; i++) {
      await page.keyboard.type(LINE, { delay: 40 });
      const landed = await composer(page).inputValue();
      if (landed !== LINE) throw new Error(`typing pass ${i + 1} left "${landed}" in the writing box, not "${LINE}"`);
      await page.keyboard.press("Shift+Home");
      await page.keyboard.press("Backspace");
    }
  })();
  const burst = Promise.all(seats.flatMap((s, a) => [say(seats[0]!, `burst ${a}: ${TEXTS[a % TEXTS.length]}`), say(s, `burst ${a}, in its task`, tasks[a % tasks.length])]));
  await Promise.all([typing, burst]);
  if (LOAD.key > 0) requireInside(await loadRuns(page), "key", "", typingFrom, await page.evaluate(() => performance.now()), "the typing scene's keys", 100);
  const typed = await drain(page);
  const keys = typed.events
    .filter((e) => e.name.startsWith("key"))
    .map((e) => e.duration)
    .sort((a, b) => a - b);
  if (typed.keys < 3 * LINE.length * 2) throw new Error(`only ${typed.keys} key events reached the writing box, at least ${3 * LINE.length * 2} needed`);
  const every = [...Array<number>(Math.max(0, typed.keys - keys.length)).fill(16), ...keys];
  report[`typing while ${AGENTS} agents post`] = {
    keyEvents: typed.keys,
    keyEventsOver16ms: keys.length,
    over50ms: keys.filter((d) => d > 50).length,
    p95Ms: Math.round(every[Math.floor(every.length * 0.95)] ?? 0),
    worstMs: Math.round(keys.at(-1) ?? 0),
    longTasks: typed.longTasks,
    worstLongMs: typed.worstMs,
  };
  log("typing", JSON.stringify(report[`typing while ${AGENTS} agents post`]));

  const base = await patiently(() => runAgent(seatBase(seats[0]!)));
  report["fold base before the soak"] = base;
  log("fold base before the soak", JSON.stringify(base));
  log(`soak: ${SOAK_MIN} minutes`);
  const blocksAtStart = await docBlocks(page);
  await cdp.send("HeapProfiler.collectGarbage");
  const clonesAtStart = ALLOC ? await page.evaluate(() => ({ ...(window as unknown as { __clones: { calls: number; measured: number; chars: number } }).__clones })) : null;
  await cdp.send("HeapProfiler.startSampling", { samplingInterval: 8192, ...(ALLOC ? { includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true } : {}) });
  await page.evaluate(() => void ((window as unknown as { __builds: number }).__builds = 0));
  const soakEnd = Date.now() + SOAK_MIN * 60000;
  let soakSent = 0;
  const posting = Promise.all(
    (process.env.PERF_SOAK_POST === "0" ? [] : agents).map(async (agent, a) => {
      while (Date.now() < soakEnd) {
        const n = MESSAGES + soakSent++;
        const inTask = n % 5 === 0 && tasks.length > 0;
        const to = inTask ? ["--to", `T${tasks[n % tasks.length]!}`] : [];
        await as(inTask ? agent : LEAD, ["send", ...to, `S${n}: ${TEXTS[(n + a) % TEXTS.length]}`]);
        await new Promise((r) => setTimeout(r, 4000 + Math.random() * 4000));
      }
    }),
  );
  let minute = 0;
  const idle = { longTasks: 0, longMs: 0, worstMs: 0 };
  while (Date.now() < soakEnd) {
    await page.waitForTimeout(60000);
    minute++;
    const d = await drain(page);
    idle.longTasks += d.longTasks;
    idle.longMs += d.longMs;
    idle.worstMs = Math.max(idle.worstMs, d.worstMs);
    if (process.env.PERF_SOAK_TABS !== "0") for (const v of ["Board", "Spec", "Work", "Conversation"] as const) await tab(page, v, v === "Conversation" ? ANY : markers[v]);
    await drain(page);
    await mark(`soak minute ${minute}`);
    if (minute === 1 || minute % 5 === 0 || Date.now() >= soakEnd) log(`census at soak minute ${minute}`, JSON.stringify(await census(page)));
  }
  await posting;
  if (soakSent) {
    await as(LEAD, ["send", LAST]);
    soakSent++;
    await page
      .locator(PLACES.Conversation.shows)
      .filter({ hasText: LAST })
      .first()
      .waitFor({ timeout: 30000 })
      .catch((cause: unknown) => {
        throw new Error(`the page never showed "${LAST}", so what it did in the soak counts for nothing`, { cause });
      });
  }
  const built = await page.evaluate(() => (window as unknown as { __builds: number }).__builds);
  if (soakSent && !built) throw new Error("the open channel was never built again in the soak: the counter found no component with a member and a view");
  await cdp.send("HeapProfiler.collectGarbage");
  const { profile: sampled } = (await cdp.send("HeapProfiler.getSamplingProfile")) as unknown as { profile: { head: HeapSite } };
  await cdp.send("HeapProfiler.stopSampling");
  const sampledKey = ALLOC ? "soak: everything allocated in it, collected or not, by file (sampled)" : "soak: what was allocated in it and is still held, by file (sampled)";
  const bySite = liveByChunk(sampled.head);
  report[sampledKey] = {
    docBlocksAtStart: blocksAtStart,
    docBlocksAtEnd: await docBlocks(page),
    ...bySite,
    ...(ALLOC ? { messagesSent: soakSent, perMessageKB: soakSent ? Math.round((bySite.totalMB * 1024) / soakSent) : null } : {}),
  };
  if (clonesAtStart) {
    const end = await page.evaluate(() => ({ ...(window as unknown as { __clones: { calls: number; measured: number; chars: number } }).__clones }));
    const calls = end.calls - clonesAtStart.calls;
    const measured = end.measured - clonesAtStart.measured;
    const avgChars = measured ? (end.chars - clonesAtStart.chars) / measured : 0;
    const key = "soak: structuredClone calls in the page, with the JSON size of every 25th";
    report[key] = { calls, perMessage: soakSent ? Math.round(calls / soakSent) : null, avgKB: Math.round(avgChars / 1024), estimatedMB: mb(calls * avgChars) };
    log("soak clones", JSON.stringify(report[key]));
  }
  log(ALLOC ? "soak allocated" : "soak held", JSON.stringify(report[sampledKey]));
  const soak = idle;
  const soakHeap = heap.filter((h) => h.phase.startsWith("soak"));
  const first = soakHeap[0];
  const last = soakHeap.at(-1);
  report.soak = {
    messagesSent: soakSent,
    channelBuildsPerMessage: soakSent ? built / soakSent : null,
    longTasks: soak.longTasks,
    longMs: soak.longMs,
    worstMs: soak.worstMs,
    heapSlopeMBPerHour: first && last && last.atMin > first.atMin ? Math.round(((last.heapMB - first.heapMB) / (last.atMin - first.atMin)) * 60 * 10) / 10 : null,
    nodesSlopePerHour: first && last && last.atMin > first.atMin ? Math.round(((last.nodes - first.nodes) / (last.atMin - first.atMin)) * 60) : null,
    listenersSlopePerHour: first && last && last.atMin > first.atMin ? Math.round(((last.listeners - first.listeners) / (last.atMin - first.atMin)) * 60) : null,
  };
  report.heap = heap;
  log("soak", JSON.stringify(report.soak));
  if (OUT) writeFileSync(OUT, JSON.stringify(report, null, 2));
  else console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  cli.stop();
  await stopDaemon(daemonSock(cli.home));
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
