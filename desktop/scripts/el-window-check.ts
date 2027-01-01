import { spawn, spawnSync, type ChildProcess, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { agentCli } from "../../scripts/drive-app.ts";
import { startLocalRelay } from "../../scripts/local-relay.ts";
import { closeAction } from "../src/close-action.ts";
import { TEST_STORE_FILE } from "../src/test-store.ts";

const NEEDED = ["Xvfb", "openbox", "xdotool", "xprop", "xwininfo", "dbus-run-session"];
const USAGE = `usage (on Linux, with ${NEEDED.join(", ")} installed; it starts a screen of its own):
  bun desktop/scripts/el-window-check.ts <the app packed with --kind test> <folder for what a failed step leaves>`;

const [given, kept] = process.argv.slice(2);
if (!given || !kept || process.platform !== "linux") {
  console.error(USAGE);
  process.exit(2);
}
const missing = NEEDED.filter((name) => !Bun.which(name));
if (missing.length) {
  console.error(`not installed: ${missing.join(", ")}\n${USAGE}`);
  process.exit(2);
}
let exe = resolve(given);
const out = resolve(kept);
for (const theirs of ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"]) delete process.env[theirs];

const CHANNEL = "window check";
const AGENT = "bot";
const LINK = "https://example.com/window-check?a=1";
const COLD = "mc2-AAAAAAAAAAAAAAAAAAAAAA-coldcoldcoldcold";
const WARM = "mc2-AAAAAAAAAAAAAAAAAAAAAQ-warmwarmwarmwarm";
const MESSAGE = "Error";
const SCALE = 2;
const SAID = `typed on a keyboard ${LINK}`;
const FAR = 40;
const HANG_ANSWER_MS = 1_500;
const STEP_MS = 120_000;

type Point = { x: number; y: number };
type Place = Point & { width: number; height: number };

const root = mkdtempSync(join(tmpdir(), "kiwi-window-"));
const bin = join(root, "bin");
const opened = join(root, "opened.txt");
const data = join(root, "data");
const damaged = join(root, "damaged");
const appLog = join(root, "app.log");
const cookie = join(root, "xauthority");
const env: Record<string, string> = {
  PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
  LANG: "C.UTF-8",
  HOME: join(root, "home"),
  XAUTHORITY: cookie,
  XDG_RUNTIME_DIR: join(root, "run"),
  XDG_SESSION_TYPE: "x11",
  KIWI_EL_DATA: data,
  KIWI_EL_TEST_STORE: "1",
};

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 15_000 });
  if (r.error) throw new Error(`${cmd} didn't run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

const xdo = (...args: string[]): string => run("xdotool", args);

async function within<T>(what: string, limitMs: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new Error(`not so after ${limitMs / 1000} s: ${what}`)), limitMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function until<T>(what: string, limitMs: number, look: () => Promise<T | null | false> | T | null | false): Promise<T> {
  const end = Date.now() + limitMs;
  const seen = async (): Promise<T> => {
    for (;;) {
      const now = await look();
      if (now !== null && now !== false) return now;
      if (Date.now() > end) throw new Error(`not so after ${limitMs / 1000} s: ${what}`);
      await Bun.sleep(50);
    }
  };
  return within(what, limitMs + 1_000, seen());
}

const managed = (): boolean => run("xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"]).includes("window id");

let sayBroken: (why: Error) => void = () => {};
const broken = new Promise<never>((_, fail) => {
  sayBroken = fail;
});
broken.catch(() => {});

function launch(cmd: string, args: string[], stdio: StdioOptions): ChildProcess {
  const child = spawn(cmd, args, { env, detached: true, stdio });
  child.on("error", (e) => sayBroken(new Error(`${cmd} didn't start: ${e.message}`)));
  return child;
}

const running = (p: ChildProcess): boolean => p.exitCode === null && p.signalCode === null;

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const at = server.address();
      server.close(() => (at && typeof at === "object" ? ok(at.port) : fail(new Error("no free port"))));
    });
  });
}

const links = (): string[] => readFileSync(opened, "utf8").split("\n").filter(Boolean);

function prepare(): void {
  for (const dir of [bin, join(root, "home"), join(root, "run"), join(root, "relay"), join(root, "agent"), out]) mkdirSync(dir, { recursive: true });
  chmodSync(join(root, "run"), 0o700);
  writeFileSync(opened, "");
  writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opened}'\n`);
  chmodSync(join(bin, "xdg-open"), 0o755);
}

const LAUNCHER_BYTES = 4_096;

function imageIn(file: string): string | null {
  if (file.endsWith(".AppImage")) return file;
  return statSync(file).size > LAUNCHER_BYTES ? null : (/"([^"]+\.AppImage)"/.exec(readFileSync(file, "utf8"))?.[1] ?? null);
}

const installs = [join(root, "app"), join(root, "home", "Applications"), join(root, "home", ".local", "share", "Channels")];
const fileAt = (file: string): string => {
  const { ino, size, mtimeMs } = statSync(file);
  return `${ino} ${size} ${mtimeMs}`;
};
let packed = "";

function whereNoUpdateGoes(): void {
  const image = imageIn(exe);
  if (image) {
    for (const dir of installs) mkdirSync(dir, { recursive: true });
    exe = join(installs[0]!, basename(image));
    cpSync(image, exe);
    env["APPIMAGE_EXTRACT_AND_RUN"] = "1";
    for (const dir of installs) chmodSync(dir, 0o555);
  }
  packed = fileAt(exe);
}

function sameApp(): void {
  if (fileAt(exe) !== packed) throw new Error(`${exe} is no longer the app this check was given: something replaced it, perhaps the app's own update`);
}

const ANY_HOST = 0xffff;

function cookieForAnyScreen(): Buffer {
  const number = (n: number): Buffer => {
    const two = Buffer.alloc(2);
    two.writeUInt16BE(n);
    return two;
  };
  const sized = (part: Buffer): Buffer => Buffer.concat([number(part.length), part]);
  return Buffer.concat([number(ANY_HOST), sized(Buffer.alloc(0)), sized(Buffer.alloc(0)), sized(Buffer.from("MIT-MAGIC-COOKIE-1")), sized(randomBytes(16))]);
}

let screen: ChildProcess | null = null;

async function ownScreen(): Promise<void> {
  const number = join(root, "display");
  const said = join(root, "xvfb.log");
  const log = openSync(said, "a");
  writeFileSync(cookie, cookieForAnyScreen(), { mode: 0o600 });
  const xvfb = launch("Xvfb", ["-displayfd", "3", "-auth", cookie, "-screen", "0", "1600x1000x24", "-nolisten", "tcp", "-noreset"], ["ignore", log, log, openSync(number, "w")]);
  screen = xvfb;
  const display = await until("Xvfb says which display it is", 15_000, () => {
    if (!running(xvfb)) throw new Error(`Xvfb ended (${xvfb.exitCode ?? xvfb.signalCode}): ${readFileSync(said, "utf8").trim()}`);
    return /^(\d+)\n/.exec(readFileSync(number, "utf8"))?.[1] ?? null;
  });
  env["DISPLAY"] = `:${display}`;
  launch("openbox", [], "ignore");
  await until("openbox manages the display", 15_000, managed);
}

let app: ChildProcess;
let debugPort = 0;

const start = (...links: string[]): ChildProcess => {
  sameApp();
  const started = launch("dbus-run-session", ["--", exe, "--no-sandbox", `--remote-debugging-port=${debugPort}`, ...links], ["ignore", "pipe", "pipe"]);
  for (const from of [started.stdout, started.stderr]) from?.on("data", (chunk: Buffer) => appendFileSync(appLog, chunk));
  return started;
};

async function openPage(): Promise<Page> {
  const at = `http://127.0.0.1:${debugPort}`;
  await until("the app opened its page", 60_000, async () => {
    if (!running(app)) throw new Error(`the app ended (${app.exitCode ?? app.signalCode}) before it opened its page`);
    const pages = await fetch(`${at}/json`, { signal: AbortSignal.timeout(5_000) })
      .then((r) => r.json() as Promise<{ url: string }[]>)
      .catch(() => []);
    return pages.some((p) => p.url.startsWith("app://"));
  });
  const browser = await chromium.connectOverCDP(at);
  const page = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith("app://"));
  if (!page) throw new Error("the app's page can't be reached");
  page.setDefaultTimeout(20_000);
  return page;
}

async function startAlone(...links: string[]): Promise<void> {
  debugPort = await freePort();
  app = start(...links);
}

const groupRuns = (leader: ChildProcess): boolean => {
  try {
    return process.kill(-leader.pid!, 0);
  } catch {
    // No process of that group is left.
    return false;
  }
};

async function quit(leader: ChildProcess): Promise<void> {
  process.kill(-leader.pid!, "SIGTERM");
  await until("the app and all it started have ended", 20_000, () => !groupRuns(leader));
}

const shown = (by: "--class" | "--name" = "--class", what = "channels"): string[] => {
  const r = spawnSync("xdotool", ["search", "--onlyvisible", by, what], { env, encoding: "utf8", timeout: 15_000 });
  return (r.stdout ?? "").split("\n").filter(Boolean);
};

const placeOf = (win: string): Place => {
  const fields = new Map(
    xdo("getwindowgeometry", "--shell", win)
      .split("\n")
      .map((line) => line.split("=") as [string, string]),
  );
  const [x, y, width, height] = ["X", "Y", "WIDTH", "HEIGHT"].map((name) => Number(fields.get(name)));
  return { x: x!, y: y!, width: width!, height: height! };
};
const samePlace = (a: Place, b: Place): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const maximized = (win: string): boolean => /MAXIMIZED_VERT/.test(run("xprop", ["-id", win, "_NET_WM_STATE"])) && /MAXIMIZED_HORZ/.test(run("xprop", ["-id", win, "_NET_WM_STATE"]));
const iconic = (win: string): boolean => /Iconic/.test(run("xprop", ["-id", win, "WM_STATE"]));
const focused = (win: string): boolean => run("xprop", ["-root", "_NET_ACTIVE_WINDOW"]).endsWith(`0x${Number(win).toString(16)}`);

const pointAt = (win: string, at: Point): string[] => ["mousemove", "--window", win, String(Math.round(at.x)), String(Math.round(at.y))];
const click = (win: string, at: Point): string => xdo(...pointAt(win, at), "click", "1");

async function pageFills(page: Page, win: string): Promise<void> {
  await until("the page is as large as the window", 10_000, async () => {
    const { width, height } = placeOf(win);
    return page.evaluate(([w, h]) => innerWidth === w && innerHeight === h, [width, height] as const);
  });
}

async function middleOf(target: Locator): Promise<Point> {
  await target.waitFor();
  let last = "";
  return until("a control that stays in place with nothing over it", 15_000, async () => {
    const at = await target.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2;
      const y = r.y + r.height / 2;
      const top = document.elementFromPoint(x, y);
      return top && el.contains(top) ? { x, y } : null;
    });
    const now = JSON.stringify(at);
    const still = now === last;
    last = now;
    return at && still ? at : null;
  });
}

const press = async (win: string, target: Locator): Promise<void> => void click(win, await middleOf(target));

async function write(win: string, page: Page, field: Locator, text: string): Promise<void> {
  await press(win, field);
  await until("the pressed field has the keyboard", 10_000, () => field.evaluate((el) => el === document.activeElement));
  xdo("type", "--delay", "15", text);
  await until(`the field holds "${text}"`, 10_000, async () => (await field.inputValue()) === text);
}

async function heardClick(page: Page, win: string): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.dataset["heard"] = "";
    addEventListener("click", () => (document.documentElement.dataset["heard"] = "click"), { capture: true, once: true });
  });
  const { width, height } = placeOf(win);
  click(win, { x: width / 2, y: height - 30 });
  await until("a real click arrives in the page", 10_000, () => page.evaluate(() => document.documentElement.dataset["heard"] === "click"));
}

const emptyBar = (page: Page): Promise<Point> =>
  page.evaluate(() => {
    const bar = document.querySelector(".v2-main .v2-bar, .v2-bar");
    if (!bar) throw new Error("the window has no top bar");
    const r = bar.getBoundingClientRect();
    const y = r.y + r.height / 2;
    const free: number[] = [];
    let best: number[] = [];
    for (let x = Math.ceil(r.left); x < r.right; x += 4) {
      const top = document.elementFromPoint(x, y);
      if (top && bar.contains(top) && !top.closest("button, a, input, h1, .v2-anchor")) free.push(x);
      else free.length = 0;
      if (free.length > best.length) best = [...free];
    }
    if (best.length < 10) throw new Error("the top bar has no empty part to drag");
    return { x: best[Math.floor(best.length / 2)]!, y };
  });

async function drag(win: string, from: Point): Promise<void> {
  const before = placeOf(win);
  xdo(...pointAt(win, from), "mousedown", "1");
  try {
    await until("the window follows the pointer", 10_000, () => {
      xdo("mousemove_relative", "--", "6", "4");
      const now = placeOf(win);
      return now.x - before.x >= FAR && now.y > before.y;
    });
  } finally {
    xdo("mouseup", "1");
  }
  const after = placeOf(win);
  if (after.width !== before.width || after.height !== before.height)
    throw new Error(`dragging the bar changed the window's size from ${before.width}x${before.height} to ${after.width}x${after.height}`);
}

async function dragFromButton(page: Page, win: string, from: Point): Promise<void> {
  const before = placeOf(win);
  await page.evaluate(() => {
    document.documentElement.dataset["let"] = "";
    addEventListener("pointerup", () => (document.documentElement.dataset["let"] = "go"), { capture: true, once: true });
  });
  xdo(...pointAt(win, from), "mousedown", "1");
  for (let n = 0; n < 12; n++) xdo("mousemove_relative", "--", "-6", "4");
  xdo("mouseup", "1");
  await until("the page, not the window manager, hears the button let go", 10_000, () => page.evaluate(() => document.documentElement.dataset["let"] === "go"));
  const after = placeOf(win);
  if (!samePlace(before, after)) throw new Error(`a drag that began on a button moved the window from ${before.x},${before.y} to ${after.x},${after.y}`);
}

async function asksAbout(page: Page, code: string): Promise<void> {
  const field = page.getByRole("dialog", { name: "Join a channel" }).getByRole("textbox").first();
  await field.waitFor({ timeout: 30_000 });
  await until(`the window asks about the invite ${code}`, 15_000, async () => (await field.inputValue()) === code);
}

const waitedInVain = (): number => {
  const log = join(data, "logs", "main.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("the window's page wasn't ready").length - 1 : 0;
};

async function onWayland(): Promise<void> {
  const socket = "window-check";
  const log = openSync(join(out, "weston.log"), "w");
  const weston = launch("weston", ["--backend=headless", `--socket=${socket}`, "--width=2560", "--height=1600", `--scale=${SCALE}`, "--idle-time=0"], ["ignore", log, log]);
  await until("weston takes windows", 15_000, () => {
    if (!running(weston)) throw new Error(`weston ended (${weston.exitCode ?? weston.signalCode}): ${readFileSync(join(out, "weston.log"), "utf8").trim()}`);
    return existsSync(join(root, "run", socket));
  });
  const x11 = env["DISPLAY"]!;
  delete env["DISPLAY"];
  Object.assign(env, { WAYLAND_DISPLAY: socket, XDG_SESSION_TYPE: "wayland" });
  const before = waitedInVain();
  try {
    await startAlone();
    const there = (page = await openPage());
    await there.locator(".v2").waitFor();
    await until(`the page is drawn at the screen's scale of ${SCALE}`, 15_000, () =>
      there.evaluate((scale) => devicePixelRatio === scale && document.visibilityState === "visible" && innerWidth > 0, SCALE),
    );
    await there.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))));
    if (waitedInVain() > before) throw new Error("the window came up only because the app stopped waiting for its page");
    await quit(app);
  } finally {
    Object.assign(env, { DISPLAY: x11, XDG_SESSION_TYPE: "x11" });
    delete env["WAYLAND_DISPLAY"];
  }
  await quit(weston);
}

let at = "";
let page: Page | null = null;
const step = async <T>(name: string, act: () => Promise<T>): Promise<T> => {
  at = name;
  const from = Date.now();
  const got = await within(`the step "${name}" ended`, STEP_MS, Promise.race([act(), broken]));
  console.log(`ok  ${name} (${Date.now() - from} ms)`);
  return got;
};

async function keepWhatIsThere(): Promise<void> {
  await page?.screenshot({ path: join(out, "window.png"), timeout: 10_000 }).catch((e: unknown) => console.error(`no picture of the window: ${String(e)}`));
  const tree = spawnSync("xwininfo", ["-root", "-tree"], { env, encoding: "utf8", timeout: 15_000 });
  writeFileSync(join(out, "windows.txt"), tree.stdout ?? String(tree.error));
  if (existsSync(appLog)) cpSync(appLog, join(out, "app.log"));
  const logs = [data, damaged].map((dir) => join(dir, "logs", "main.log"));
  if (existsSync(logs[0]!)) cpSync(logs[0]!, join(out, "main.log"));
  if (existsSync(logs[1]!)) cpSync(logs[1]!, join(out, "damaged.log"));
  for (const file of [appLog, ...logs]) if (existsSync(file)) console.error(`--- ${file}\n${readFileSync(file, "utf8").split("\n").slice(-30).join("\n")}`);
}

function ours(): number[] {
  return readdirSync("/proc").flatMap((name) => {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) return [];
    try {
      return ["environ", "cmdline"].some((file) => readFileSync(`/proc/${pid}/${file}`, "utf8").includes(root)) ? [pid] : [];
    } catch {
      // It ended meanwhile, or it is another user's.
      return [];
    }
  });
}

function signal(name: "SIGTERM" | "SIGKILL", pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // It already ended.
    }
  }
}

async function endAll(graceMs: number): Promise<string[]> {
  const wrong: string[] = [];
  const onScreen = (): number[] => ours().filter((pid) => pid !== screen?.pid);
  const gone = (left: () => number[], ms: number): Promise<boolean> => until("all have ended", ms, () => left().length === 0).catch(() => false);
  const kill = (left: () => number[]): Promise<boolean> =>
    gone(() => {
      const still = left();
      signal("SIGKILL", still);
      return still;
    }, 3_000);
  signal("SIGTERM", onScreen());
  if (!(await gone(onScreen, graceMs))) {
    wrong.push(`${onScreen().length} of its processes didn't end in ${graceMs / 1000} s and were killed`);
    await kill(onScreen);
  }
  signal("SIGTERM", ours());
  if (!(await gone(ours, 2_000)) && !(await kill(ours))) wrong.push(`still running: ${ours().join(", ")}`);
  for (const dir of installs) if (existsSync(dir)) chmodSync(dir, 0o755);
  rmSync(root, { recursive: true, force: true });
  return wrong;
}

let ending: Promise<string[]> | null = null;
const end = (graceMs: number): Promise<string[]> => (ending ??= endAll(graceMs));

let stopped = false;
const stop = async (by: "SIGINT" | "SIGTERM", code: number): Promise<void> => {
  if (stopped) return;
  stopped = true;
  console.error(`el-window-check: stopped by ${by} at: ${at}`);
  for (const line of await end(3_000)) console.error(`el-window-check: ${line}`);
  process.exit(code);
};
process.on("SIGINT", () => void stop("SIGINT", 130));
process.on("SIGTERM", () => void stop("SIGTERM", 143));

let failed = false;

try {
  prepare();
  whereNoUpdateGoes();
  await step("a screen of its own, with a window manager", ownScreen);
  await step("a relay of its own", async () => {
    const { port } = await startLocalRelay(join(root, "relay"), null, { rateLimits: false });
    env["KIWI_EL_RELAY"] = `http://127.0.0.1:${port}/`;
  });
  const kiwi = agentCli(join(root, "agent"));
  const opening = async (): Promise<[Page, string]> => {
    await startAlone();
    const first = (page = await openPage());
    const win = await until("one window of Channels on the screen", 30_000, () => {
      const all = shown();
      return all.length === 1 ? all[0]! : null;
    });
    await until("the window has the keyboard", 10_000, () => focused(win));
    await pageFills(first, win);
    await first.locator(".v2").waitFor();
    return [first, win];
  };
  const [p, win] = await step("the app starts and shows its window", opening);
  const where = p.url();

  await step("the tools work: a click in the page arrives there", () => heardClick(p, win));

  const side = p.getByRole("navigation", { name: "Channels" });
  await step("a channel is named and created with the pointer and the keyboard", async () => {
    await press(win, side.getByRole("button", { name: "New channel" }));
    const form = p.getByRole("dialog", { name: "New channel" });
    await write(win, p, form.getByRole("textbox").first(), CHANNEL);
    await press(win, form.getByText("Invite one", { exact: true }));
    await press(win, form.getByRole("button", { name: "Create channel" }));
    await form.waitFor({ state: "detached" });
    await p.locator(".v2-bar-title", { hasText: CHANNEL }).waitFor();
  });

  await step("the agent the window invites joins as the orchestrator, and its chat opens", async () => {
    const line = p.locator(".v2-main code").filter({ hasText: "--invite" }).first();
    await line.waitFor();
    const [, asked = ""] = /' kiwi (join .+)$/.exec((await line.innerText()).trim()) ?? [];
    if (!asked) throw new Error("the window shows no command to join with");
    const joining = kiwi([...asked.split(" "), "--as", AGENT], 90_000);
    const matches = p.getByRole("button", { name: /^It matches/ });
    const needs = p.getByRole("button", { name: /^Needs you/ }).first();
    await Promise.race([matches.or(needs).first().waitFor({ timeout: 60_000 }), joining]);
    if (!(await matches.isVisible())) await press(win, needs);
    await press(win, matches);
    await joining;
    await p.locator(".v2-main .composer textarea").first().waitFor();
  });

  await step("a message is typed and sent", async () => {
    const box = p.locator(".v2-main .composer textarea").first();
    await write(win, p, box, SAID);
    xdo("key", "ctrl+Return");
    await p.locator(".v2-main .msg:not(.is-pending)", { hasText: "typed on a keyboard" }).waitFor();
    await until("the composer is empty again", 10_000, async () => (await box.inputValue()) === "");
  });

  const stillHere = async (): Promise<void> => {
    if (p.url() !== where) throw new Error(`the window went from ${where} to ${p.url()}`);
    if (shown().length > 1) throw new Error(`Channels has ${shown().length} windows on the screen`);
    const sent = links();
    if (sent.length !== 1 || sent[0] !== LINK) throw new Error(`the browser was asked to open ${JSON.stringify(sent)}, not ${LINK} once`);
  };
  await step("a link pressed with Ctrl opens in the browser, and the window stays where it is", async () => {
    const link = p.locator(`.v2-main .msg a[href="${LINK}"]`).first();
    const spot = await middleOf(link);
    if (links().length) throw new Error(`the browser was asked to open ${JSON.stringify(links())} before the link was pressed`);
    xdo(...pointAt(win, spot), "keydown", "ctrl", "click", "1", "keyup", "ctrl");
    await until("the browser is asked for the address", 15_000, () => links().length > 0);
    await stillHere();
  });

  const control = (label: string): Locator => p.locator(".wm-controls").getByRole("button", { name: label, exact: true });
  await step("Maximize fills the screen, and Restore puts the window back", async () => {
    const before = placeOf(win);
    await press(win, control("Maximize window"));
    await until("the window is maximized", 10_000, () => maximized(win));
    await control("Restore window").waitFor();
    const [width, height] = xdo("getdisplaygeometry").split(" ").map(Number);
    await until("the window fills the screen", 10_000, () => placeOf(win).width === width && placeOf(win).height === height);
    await pageFills(p, win);
    await press(win, control("Restore window"));
    await until("the window is no longer maximized", 10_000, () => !maximized(win));
    await control("Maximize window").waitFor();
    await until("the window is back where it was", 10_000, () => samePlace(before, placeOf(win)));
    await pageFills(p, win);
  });

  await step("Minimize takes the window off the screen", async () => {
    await press(win, control("Minimize window"));
    await until("the window is minimized", 10_000, () => iconic(win));
    xdo("windowactivate", win);
    await until("the window is back on the screen", 10_000, () => !iconic(win) && shown().includes(win) && focused(win));
  });

  await step("an empty part of the top bar moves the window, a button in it doesn't", async () => {
    await drag(win, await emptyBar(p));
    await heardClick(p, win);
    await dragFromButton(p, win, await middleOf(p.locator(".v2-bar").getByRole("button", { name: "Channel settings" })));
    await heardClick(p, win);
  });

  await step("Close keeps the app running, and starting it again shows the window", async () => {
    await stillHere();
    const action = closeAction(false, env);
    await press(win, control("Close window"));
    await until(`the window is ${action === "hide" ? "hidden" : "minimized"}`, 10_000, () => (action === "hide" ? !shown().includes(win) : iconic(win)));
    if (!running(app)) throw new Error("Close ended the app");
    const second = start();
    await until("the window is on the screen again", 30_000, () => shown().includes(win) && !iconic(win));
    await until("the second start ended by itself", 30_000, () => !running(second));
    if (!running(app)) throw new Error("the first app ended when it was started again");
    await heardClick(p, win);
    await stillHere();
  });

  const away = (): boolean => !shown().includes(win) || iconic(win);
  const back = async (): Promise<void> => {
    const second = start();
    await until("the window is on the screen again", 30_000, () => !away());
    await until("the second start ended by itself", 30_000, () => !running(second));
    await until("the window has the keyboard", 10_000, () => focused(win));
  };
  const form = p.getByRole("dialog", { name: "New channel" });
  const openForm = async (): Promise<Locator> => {
    await press(win, side.getByRole("button", { name: "New channel" }));
    return form.getByRole("textbox").first();
  };
  const HALF = "half a name";
  await step("Ctrl+W, held, closes only the dialog in front and keeps what was typed; pressed again it closes the window", async () => {
    await write(win, p, await openForm(), HALF);
    xdo("keydown", "ctrl", "keydown", "w", "sleep", "1.5", "keyup", "w", "keyup", "ctrl");
    await form.waitFor({ state: "detached" });
    await Bun.sleep(HANG_ANSWER_MS);
    if (away()) throw new Error("holding Ctrl+W took the window away behind the dialog");
    const name = await openForm();
    await until("the typed name is there again", 10_000, async () => (await name.inputValue()) === HALF);
    xdo("key", "ctrl+w");
    await form.waitFor({ state: "detached" });
    xdo("key", "ctrl+w");
    await until("the window is out of the way", 10_000, away);
    if (!running(app)) throw new Error("Ctrl+W ended the app");
    await back();
  });

  const hang = async (ms: number): Promise<void> => {
    await p.evaluate((busy) => {
      setTimeout(() => {
        const end = Date.now() + busy;
        while (Date.now() < end);
      });
    }, ms);
    await Bun.sleep(200);
  };
  await step("while the page hangs, Ctrl+W still closes the window, and the page closes nothing when it wakes", async () => {
    await openForm();
    await form.waitFor();
    await hang(6_000);
    xdo("key", "ctrl+w");
    await until("the window is out of the way while its page hangs", 4_000, away);
    await p.evaluate(() => document.readyState);
    await Bun.sleep(HANG_ANSWER_MS);
    await back();
    if (!(await form.isVisible())) throw new Error("the page closed the dialog for a Ctrl+W the app had already answered");
    xdo("key", "ctrl+w");
    await form.waitFor({ state: "detached" });
  });

  await step("a join link shows the hidden window and asks about its invite", async () => {
    await press(win, control("Close window"));
    await until("the window is out of the way", 10_000, () => !shown().includes(win) || iconic(win));
    const second = start(`kiwi://join/${WARM}`);
    await until("the window is on the screen again", 30_000, () => shown().includes(win) && !iconic(win));
    await asksAbout(p, WARM);
    await until("the second start ended by itself", 30_000, () => !running(second));
  });

  await step("Ctrl+Q ends the app while its page hangs", async () => {
    await hang(60_000);
    xdo("key", "ctrl+q");
    await until("the app and all it started have ended", 20_000, () => !groupRuns(app));
  });

  await step("a join link starts the app and asks about its invite", async () => {
    await startAlone(`kiwi://join/${COLD}`);
    await asksAbout((page = await openPage()), COLD);
    await quit(app);
  });

  if (Bun.which("weston")) await step(`the app starts on Wayland with no X server, at a scale of ${SCALE}`, onWayland);
  else if (process.env["KIWI_EXPECT_WAYLAND"] === "1") throw new Error("weston isn't installed, so the start on Wayland can't be checked");
  else console.log("left out: the start on Wayland (weston isn't installed)");

  await step("an app that can't start says so, and ends when its message is closed", async () => {
    mkdirSync(damaged);
    writeFileSync(join(damaged, TEST_STORE_FILE), JSON.stringify({ channels: 0 }));
    env["KIWI_EL_DATA"] = damaged;
    page = null;
    await startAlone();
    const message = await until("the message is on the screen", 30_000, () => shown("--name", `^${MESSAGE}$`)[0] ?? null);
    xdo("windowactivate", "--sync", message, "key", "Return");
    await until("the app ended", 20_000, () => !running(app));
    if (app.exitCode !== 1) throw new Error(`the app ended with ${app.exitCode ?? app.signalCode}, not 1`);
  });

  await step("the app is still the file this check was given", async () => sameApp());
} catch (e) {
  failed = true;
  if (!stopped) {
    console.error(`el-window-check: ${at}: ${e instanceof Error ? e.message : String(e)}`);
    await within("what is there was kept", 30_000, keepWhatIsThere()).catch((why: unknown) => console.error(`el-window-check: ${String(why)}`));
  }
} finally {
  for (const line of await end(15_000)) {
    failed = true;
    if (!stopped) console.error(`el-window-check: ${line}`);
  }
}

if (stopped) await Bun.sleep(5_000);
if (failed) process.exit(1);
console.log("ok: the packed app starts, and its window does what its buttons, its bar and its links say");
process.exit(0);
