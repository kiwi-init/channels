import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const SLOW_MS = 16;
const MOST_ROWS = 400;
const LEAST_TRAVEL = 1000;

if (process.argv.includes("--help")) {
  console.log(`Frame times while the new UI's conversation scrolls: the long-feed demo shot (1500 messages in #general) at 1440x900@2x,
left idle (the noise floor), then scrolled up and down by script every frame (a trackpad pace, a short fling and a fling through
48,000 px), PERF_RUNS times (3), then that long fling once more with every frame ${SLOW_MS} ms busier, the way a slow machine
runs it, and a scroll thrown to the end of the rows the feed holds on every frame. Reports the frame interval, the
frames dropped at the display's rate, the main-thread work per frame (p50/p95/max) and how many frames' work misses the --hz budget
(120: 8.3 ms, whatever rate the display gives WebKit), content that jumped on screen while scrolling, long tasks where the engine has
them, how long the feed takes to show, and the frames after sending a message at the bottom and while scrolled up.

  bun scripts/ui-scroll-fps.ts [--browser webkit|chromium] [--dist ui/dist] [--hz 120] [--theme dark|light] [--css try.css] [--json out.json] [--check]

Without --dist it builds ui/ into a temporary folder first. --css adds a stylesheet before measuring, to try a change without
a rebuild. --check fails when the page throws, renders the whole history at once or keeps hundreds of rows on a long fling
at either pace or when thrown to the end, or the content jumps while scrolling; it never fails on timings, so it skips the timed runs, scrolls once to look and draws at 1x. WebKit is the engine of the Mac and Linux apps: bunx playwright-core install webkit.`);
  process.exit(0);
}

const ROOT = resolve(import.meta.dir, "..");
const RUNS = Number(process.env.PERF_RUNS ?? 3);
const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);
const theme = flag("--theme") ?? "dark";
const out = flag("--json");
const css = flag("--css");
const HZ = Number(flag("--hz") ?? 120);
const BUDGET = 1000 / HZ;
const check = process.argv.includes("--check");
const TIMED = check ? 0 : RUNS;
const SCALE = check ? 1 : 2;

const scratch = mkdtempSync(join(tmpdir(), "kiwi-ui-scroll-"));
let dist = flag("--dist") ? resolve(flag("--dist") ?? "") : "";
if (!dist) {
  dist = join(scratch, "dist");
  const built = spawnSync("bunx", ["vite", "build", "--outDir", dist, "--emptyOutDir", "--logLevel", "warn"], { cwd: join(ROOT, "ui"), stdio: "inherit" });
  if (built.status !== 0) throw new Error("vite build failed");
}
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}`);

const server = serveDist(dist);

interface Frames {
  intervals: number[];
  work: number[];
  long: number[];
  jumps: number[];
  jumped: string[];
  most: number;
  travel: number;
  watchedFrames: number;
  trace: Step[];
}

interface Step {
  frame: number;
  down: boolean;
  rows: number;
  first: number;
  below: number;
}

interface Stats {
  frames: number;
  p50: number;
  p95: number;
  max: number;
  fps: number;
  dropped: number;
  workP50: number;
  workP95: number;
  workMax: number;
  overBudget: number;
  longTasks: number | null;
  longTaskMs: number | null;
}

const pct = (list: number[], p: number): number => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};
const round = (n: number): number => Math.round(n * 10) / 10;

function stats(all: Frames[], longSupported: boolean): Stats {
  const intervals = all.flatMap((f) => f.intervals);
  const work = all.flatMap((f) => f.work);
  const long = all.flatMap((f) => f.long);
  return {
    frames: intervals.length,
    p50: round(pct(intervals, 50)),
    p95: round(pct(intervals, 95)),
    max: round(Math.max(0, ...intervals)),
    fps: round(
      (1000 * intervals.length) /
        Math.max(
          1,
          intervals.reduce((a, b) => a + b, 0),
        ),
    ),
    dropped: intervals.filter((d) => d > pct(intervals, 50) * 1.5).length,
    workP50: round(pct(work, 50)),
    workP95: round(pct(work, 95)),
    workMax: round(Math.max(0, ...work)),
    overBudget: work.filter((w) => w > BUDGET).length,
    longTasks: longSupported ? long.length : null,
    longTaskMs: longSupported ? round(long.reduce((a, b) => a + b, 0)) : null,
  };
}

async function arm(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const w = window as unknown as { __long: number[]; __longOn: boolean };
    w.__long = [];
    w.__longOn = PerformanceObserver.supportedEntryTypes.includes("longtask");
    if (w.__longOn) new PerformanceObserver((list) => list.getEntries().forEach((e) => w.__long.push(e.duration))).observe({ type: "longtask", buffered: false });
    return w.__longOn;
  });
}

async function scroll(page: Page, phases: { dy: number; frames: number; rest?: number }[], jumpy = false, busy = 0): Promise<Frames> {
  return page.evaluate(
    async ({ steps, jumpy, busy }) => {
      const w = window as unknown as { __long: number[] };
      const feed = document.querySelector<HTMLElement>(".v2-main .feed");
      const list = feed?.querySelector(".feed-list");
      if (!feed || !list) throw new Error("no feed on screen");
      w.__long.length = 0;
      const intervals: number[] = [];
      const work: number[] = [];
      const jumps: number[] = [];
      const jumped: string[] = [];
      const channel = new MessageChannel();
      let started = 0;
      channel.port1.onmessage = () => work.push(performance.now() - started);
      const box = feed.getBoundingClientRect();
      const probe = document.body.appendChild(document.createElement("div"));
      probe.style.cssText = "position:fixed;top:0;left:0;height:1px;width:1px;pointer-events:none";
      let watched: { el: Element; top: number } | null = null;
      let most = 0;
      let applied = 0;
      let travel = 0;
      let watchedFrames = 0;
      let count = 0;
      let held = -1;
      const trace: Step[] = [];
      const px = (n: number): string => String(Math.round(n * 10) / 10);
      const name = (el: Element): string =>
        el instanceof HTMLElement && el.dataset.seq ? `#${el.dataset.seq}` : `${el.className || el.tagName.toLowerCase()} "${(el.textContent ?? "").slice(0, 16)}"`;
      const laid = (): Map<string, { top: number; tall: number }> => {
        const rows = new Map<string, { top: number; tall: number }>();
        for (const el of list.children) {
          const at = el.getBoundingClientRect();
          rows.set(name(el), { top: at.top, tall: at.height });
        }
        return rows;
      };
      let shown: { rows: Map<string, { top: number; tall: number }>; scrolled: number; blank: number } | null = null;
      const blankNow = (): number => {
        let end = box.top;
        for (const el of list.children) if (el.getClientRects().length) end = Math.max(end, el.getBoundingClientRect().bottom);
        return Math.round(box.bottom - end);
      };
      const painted = new ResizeObserver(() => {
        const kids = laid();
        if (watched?.el.isConnected) {
          watchedFrames++;
          const drift = watched.el.getBoundingClientRect().top - watched.top + applied;
          if (Math.abs(drift) > 1) {
            jumps.push(Math.abs(drift));
            const gone: string[] = [];
            const fresh: string[] = [];
            const resized: string[] = [];
            let above = 0;
            for (const [row, was] of shown?.rows ?? []) {
              if (was.top >= watched.top) continue;
              const now = kids.get(row);
              if (!now) {
                gone.push(row);
                above -= was.tall;
              } else if (Math.abs(now.tall - was.tall) > 0.5) {
                resized.push(`${row} ${px(was.tall)} to ${px(now.tall)} px`);
                above += now.tall - was.tall;
              }
            }
            const top = watched.el.getBoundingClientRect().top;
            const moved = [...kids].flatMap(([row, now]) => {
              const was = shown?.rows.get(row);
              return was && Math.abs(now.top - was.top + applied) > 1 ? [`${row} by ${px(now.top - was.top + applied)}`] : [];
            });
            const stayed = [...kids].filter(([row, now]) => {
              const was = shown?.rows.get(row);
              return was && Math.abs(now.top - was.top + applied) <= 1;
            }).length;
            for (const [row, now] of kids) {
              if (shown?.rows.has(row) || now.top >= top) continue;
              fresh.push(row);
              above += now.tall;
            }
            jumped.push(
              `frame ${count}, ${applied > 0 ? "down" : applied < 0 ? "up" : "at rest"} ${px(Math.abs(applied))} px: ${name(watched.el)} moved ${px(Math.abs(drift))} px ${drift > 0 ? "down" : "up"}. ` +
                `The feed held ${shown?.rows.size ?? 0} then ${kids.size} children, from ${[...(shown?.rows.keys() ?? [])][0] ?? "none"} then ${[...kids.keys()][0] ?? "none"}. ` +
                `Above that row: ${gone.length} gone${gone.length ? ` (${gone[0]} to ${gone.at(-1)})` : ""}, ${fresh.length} new${fresh.length ? ` (${fresh[0]} to ${fresh.at(-1)})` : ""}, ` +
                `${resized.length} resized${resized.length ? ` (${resized.slice(0, 4).join(", ")})` : ""}, ${px(above)} px in all; the feed moved its own scroll by ${px(feed.scrollTop - (shown?.scrolled ?? feed.scrollTop) - applied)} px. ` +
                `Of the rows in both frames, ${moved.length} moved (${moved[0]} to ${moved.at(-1)}) and ${stayed} stayed; the row at the top edge is ${name([...list.children].find((el) => el.getBoundingClientRect().bottom > box.top) ?? list)}. ` +
                `Under the last row the feed was empty for ${shown?.blank ?? 0} px, now ${blankNow()} px; the watched row ${watched.el.getClientRects().length ? "is laid out" : "has no box"}`,
            );
          }
        }
        shown = { rows: kids, scrolled: feed.scrollTop, blank: blankNow() };
        const rows = list.querySelectorAll(":scope > [data-seq]");
        const line = box.top + box.height / 3;
        let lo = 0;
        let hi = rows.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if ((rows[mid]?.getBoundingClientRect().bottom ?? 0) > line) hi = mid;
          else lo = mid + 1;
        }
        const el = rows[lo];
        watched = el && el.getBoundingClientRect().bottom > line ? { el, top: el.getBoundingClientRect().top } : null;
      });
      if (jumpy) painted.observe(probe);
      await new Promise<void>((done) => {
        let phase = 0;
        let left = steps[0]?.frames ?? 0;
        let rested = 0;
        let last = 0;
        const frame = (t: number) => {
          started = performance.now();
          if (last) intervals.push(t - last);
          last = t;
          const step = steps[phase];
          if (!step) return done();
          most = Math.max(most, list.children.length);
          if (list.children.length !== held) {
            held = list.children.length;
            trace.push({
              frame: count,
              down: step.dy > 0,
              rows: held,
              first: Number(list.querySelector("[data-seq]")?.getAttribute("data-seq") ?? -1),
              below: Math.round(feed.scrollHeight - feed.scrollTop - feed.clientHeight),
            });
          }
          count++;
          const before = feed.scrollTop;
          feed.scrollTop += step.dy;
          applied = feed.scrollTop - before;
          travel += Math.abs(applied);
          rested = applied === 0 ? rested + 1 : 0;
          probe.style.width = probe.style.width === "1px" ? "2px" : "1px";
          channel.port2.postMessage(0);
          if (busy) for (const until = performance.now() + busy; performance.now() < until;);
          if (--left <= 0 || (step.rest !== undefined && rested >= step.rest)) {
            rested = 0;
            phase++;
            left = steps[phase]?.frames ?? 0;
          }
          requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      });
      painted.disconnect();
      probe.remove();
      await new Promise((r) => setTimeout(r, 50));
      return { intervals, work, jumps, jumped, most, travel, watchedFrames, trace, long: [...w.__long] };
    },
    { steps: phases, jumpy, busy },
  );
}

async function toLatest(page: Page): Promise<void> {
  const jump = page.locator(".v2-main .feed-jump");
  if (await jump.count()) await jump.first().click();
  await page.waitForFunction(
    () => {
      const feed = document.querySelector<HTMLElement>(".v2-main .feed");
      if (!feed || document.querySelector(".v2-main .feed-jump")) return false;
      feed.scrollTo({ top: 1e9 });
      return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 2;
    },
    undefined,
    { timeout: 30_000, polling: "raf" },
  );
  await page.waitForTimeout(300);
}

async function watch(page: Page, ms: number, act: () => Promise<void>): Promise<Frames> {
  await page.evaluate((span) => {
    const w = window as unknown as { __long: number[]; __watch: Promise<{ intervals: number[]; work: number[] }> };
    w.__long.length = 0;
    w.__watch = new Promise((done) => {
      const intervals: number[] = [];
      const work: number[] = [];
      const channel = new MessageChannel();
      let started = 0;
      channel.port1.onmessage = () => work.push(performance.now() - started);
      const until = performance.now() + span;
      let last = 0;
      const frame = (t: number) => {
        started = performance.now();
        if (last) intervals.push(t - last);
        last = t;
        if (t > until) return done({ intervals, work });
        channel.port2.postMessage(0);
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }, ms);
  await act();
  return page.evaluate(async () => {
    const w = window as unknown as { __long: number[]; __watch: Promise<{ intervals: number[]; work: number[] }> };
    const f = await w.__watch;
    return { ...f, jumps: [], jumped: [], most: 0, travel: 0, watchedFrames: 0, trace: [], long: [...w.__long] };
  });
}

const browser = engine === "webkit" ? await webkit.launch() : await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const report: Record<string, Stats | number> = {};
const held: { pace: string; most: number; trace: Step[] }[] = [];
const jumped: string[] = [];
const jumps: Frames[] = [];
const paces = ["the trackpad scroll", "the fling", "the long fling", `the long fling with every frame ${SLOW_MS} ms busier`, "the scroll thrown to the end"];
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SCALE, colorScheme: theme === "light" ? "light" : "dark" });
  const errors: string[] = [];
  await pageErrors(page, (e) => errors.push(e), { observers: false });
  await page.goto(`http://127.0.0.1:${server.port}/?shot=long-feed&v2=1&theme=${theme}`);
  await page.waitForFunction(() => document.querySelectorAll(".v2-main .feed article").length > 0 && !document.querySelector(".v2-main .feed .md-plain"), undefined, {
    timeout: 120_000,
    polling: "raf",
  });
  report.readyMs = Math.round(await page.evaluate(() => performance.now()));
  report.rows = await page.evaluate(() => document.querySelectorAll(".v2-main .feed [data-seq]").length);
  report.nodes = await page.evaluate(() => document.querySelectorAll(".v2-main .feed *").length);
  if (css) await page.addStyleTag({ path: resolve(css) });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(check ? 300 : 1500);
  const longOn = await arm(page);

  const trackpad = check
    ? [
        { dy: -60, frames: 40 },
        { dy: 60, frames: 40 },
      ]
    : [
        { dy: -30, frames: 180 },
        { dy: 30, frames: 180 },
      ];
  const fling = check
    ? [
        { dy: -180, frames: 30 },
        { dy: 180, frames: 30 },
      ]
    : [
        { dy: -120, frames: 90 },
        { dy: 120, frames: 90 },
      ];
  const far = check
    ? [
        { dy: -300, frames: 80 },
        { dy: 300, frames: 80 },
      ]
    : [
        { dy: -120, frames: 400 },
        { dy: 120, frames: 400 },
      ];
  const thrown = check
    ? [
        { dy: -300, frames: 80 },
        { dy: 1_000_000, frames: 160, rest: 30 },
      ]
    : [
        { dy: -120, frames: 400 },
        { dy: 1_000_000, frames: 1200, rest: 120 },
      ];
  const idles: Frames[] = [];
  const runs: Frames[] = [];
  const flings: Frames[] = [];
  const fars: Frames[] = [];
  for (let i = 0; i < TIMED; i++) {
    idles.push(await scroll(page, [{ dy: 0, frames: 180 }]));
    runs.push(await scroll(page, trackpad));
    flings.push(await scroll(page, fling));
    fars.push(await scroll(page, far));
    await page.waitForTimeout(300);
  }
  jumps.push(await scroll(page, trackpad, true), await scroll(page, fling, true));
  await toLatest(page);
  const long = await scroll(page, far, true);
  await toLatest(page);
  const slow = await scroll(page, far, true, SLOW_MS);
  await toLatest(page);
  const end = await scroll(page, thrown, true);
  jumps.push(long, slow, end);
  jumped.push(...jumps.flatMap((f, i) => f.jumped.map((j) => `${paces[i]}, ${j}`)));
  if (TIMED) {
    report.idle = stats(idles, longOn);
    report.trackpad = stats(runs, longOn);
    report.fling = stats(flings, longOn);
    report.flingFar = stats(fars, longOn);
  }
  report.mostRows = Math.max(...[...fars, long].map((f) => f.most));
  report.mostRowsSlow = slow.most;
  report.mostRowsThrown = end.most;
  held.push(
    { pace: "the long fling", most: Number(report.mostRows), trace: long.trace },
    { pace: `the long fling with every frame ${SLOW_MS} ms busier`, most: slow.most, trace: slow.trace },
    { pace: "a scroll thrown to the end of the rows the feed holds, again and again", most: end.most, trace: end.trace },
  );
  report.jumps = jumps.flatMap((f) => f.jumps).length;
  report.jumpMax = round(Math.max(0, ...jumps.flatMap((f) => f.jumps)));

  if (!check) {
    const sends: Frames[] = [];
    const sendsUp: Frames[] = [];
    await page.locator(".v2-main .composer textarea").first().click();
    for (let i = 0; i < Math.max(TIMED, 1); i++) {
      await page.evaluate(() => document.querySelector(".v2-main .feed")?.scrollTo({ top: 1e9 }));
      await page.waitForTimeout(200);
      await page.keyboard.type(`perf send ${i}`);
      sends.push(await watch(page, 1200, () => page.keyboard.press("ControlOrMeta+Enter")));
      await page.keyboard.type(`perf send up ${i}`);
      await page.evaluate(() => document.querySelector(".v2-main .feed")?.scrollBy({ top: -3000 }));
      await page.waitForTimeout(200);
      sendsUp.push(await watch(page, 1200, () => page.keyboard.press("ControlOrMeta+Enter")));
    }
    report.sendAtBottom = stats(sends, longOn);
    report.sendScrolledUp = stats(sendsUp, longOn);
  }
  if (errors.length) throw new Error(`the page threw:\n${errors.join("\n")}`);
} finally {
  await browser.close();
  await server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`${engine}, 1440x900@${SCALE}x, ${theme}: ${report.rows} rows, ${report.nodes} nodes, feed ready in ${report.readyMs} ms`);
const line = (name: string, s: Stats) =>
  console.log(
    `${name.padEnd(16)} frames ${String(s.frames).padStart(4)}  interval p50 ${s.p50} p95 ${s.p95} max ${s.max} ms  ${s.fps} fps  dropped ${s.dropped}  work p50 ${s.workP50} p95 ${s.workP95} max ${s.workMax} ms, over ${round(BUDGET)} ms ${s.overBudget}${s.longTasks === null ? "" : `  long tasks ${s.longTasks} (${s.longTaskMs} ms)`}`,
  );
for (const key of ["idle", "trackpad", "fling", "flingFar", "sendAtBottom", "sendScrolledUp"]) {
  const s = report[key];
  if (typeof s === "object") line(key, s);
}
for (const { pace, most } of held) console.log(`at most ${most} children in the feed during ${pace}`);
for (const { pace, most, trace } of held) {
  if (most < MOST_ROWS) continue;
  console.log(`${pace}, each time the number of children changed:`);
  for (const t of trace)
    console.log(`  frame ${String(t.frame).padStart(3)}, going ${t.down ? "down" : "up  "}: ${String(t.rows).padStart(3)} children, the first is #${t.first}, ${t.below} px left below the screen`);
}
console.log(report.jumps ? `content jumped ${report.jumps} times while scrolling, up to ${report.jumpMax} px` : "content never jumped while scrolling");
for (const j of jumped) console.log(`  jump in ${j}`);
if (out) writeFileSync(out, JSON.stringify({ engine, theme, ...report }, null, 2));
if (check) {
  const failed = [
    ...(typeof report.rows === "number" && report.rows < 1000 ? [] : [`the feed rendered ${report.rows} rows at once: it should render the latest ones and add older ones on the way up`]),
    ...held.flatMap(({ pace, most }) => (most < MOST_ROWS ? [] : [`the feed held ${most} children during ${pace}: it should drop rows far from the screen`])),
    ...jumps.flatMap(({ travel, watchedFrames }, i) =>
      travel >= LEAST_TRAVEL && watchedFrames > 0 ? [] : [`${paces[i]} moved the feed by ${Math.round(travel)} px with a row watched in ${watchedFrames} frames: too little to say anything`],
    ),
    ...(report.jumpMax === 0 ? [] : [`the content jumped ${report.jumps} times while scrolling, up to ${report.jumpMax} px`]),
  ];
  if (failed.length) {
    console.error(failed.join("\n"));
    process.exit(1);
  }
  console.log("ok: the feed stays put while it scrolls");
}
