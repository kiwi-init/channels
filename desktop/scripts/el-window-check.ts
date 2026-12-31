import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { agentCli } from "../../scripts/drive-app.ts";
import { startLocalRelay } from "../../scripts/local-relay.ts";
import { closeAction } from "../src/close-action.ts";

const USAGE = `usage (on Linux, on a display of its own with openbox, xdotool, xprop and dbus-run-session installed):
  xvfb-run -a -s "-screen 0 1600x1000x24" bun desktop/scripts/el-window-check.ts <the app packed with --kind test> <folder for what a failed step leaves>`;

const [given, kept] = process.argv.slice(2);
if (!given || !kept || process.platform !== "linux" || !process.env["DISPLAY"]) {
  console.error(USAGE);
  process.exit(2);
}
const exe = resolve(given);
const out = resolve(kept);

const CHANNEL = "window check";
const AGENT = "bot";
const LINK = "https://example.com/window-check?a=1";
const SAID = `typed on a keyboard ${LINK}`;
const FAR = 40;

type Point = { x: number; y: number };
type Place = Point & { width: number; height: number };

function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 15_000 });
  if (r.error) throw new Error(`${cmd} didn't run: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

const xdo = (...args: string[]): string => run("xdotool", args);

async function until<T>(what: string, limitMs: number, look: () => Promise<T | null | false> | T | null | false): Promise<T> {
  const end = Date.now() + limitMs;
  for (;;) {
    const seen = await look();
    if (seen !== null && seen !== false) return seen;
    if (Date.now() > end) throw new Error(`not so after ${limitMs / 1000} s: ${what}`);
    await Bun.sleep(50);
  }
}

const managed = (): boolean => run("xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"]).includes("window id");

if (managed()) {
  console.error(`this display already has a window manager, so it may be somebody's desktop, and this check moves the pointer and types\n${USAGE}`);
  process.exit(2);
}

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

const root = mkdtempSync(join(tmpdir(), "kiwi-window-"));
const bin = join(root, "bin");
const opened = join(root, "opened.txt");
const data = join(root, "data");
const appLog = join(root, "app.log");
for (const dir of [bin, join(root, "home"), join(root, "run"), join(root, "relay"), join(root, "agent"), out]) mkdirSync(dir, { recursive: true });
chmodSync(join(root, "run"), 0o700);
writeFileSync(opened, "");
writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${opened}'\n`);
chmodSync(join(bin, "xdg-open"), 0o755);

const links = (): string[] => readFileSync(opened, "utf8").split("\n").filter(Boolean);

const { relay, port: relayPort } = await startLocalRelay(join(root, "relay"), null, { rateLimits: false });
const relayUrl = `http://127.0.0.1:${relayPort}/`;
const debugPort = await freePort();
const env: Record<string, string> = {
  PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`,
  DISPLAY: process.env["DISPLAY"],
  ...(process.env["XAUTHORITY"] ? { XAUTHORITY: process.env["XAUTHORITY"] } : {}),
  LANG: "C.UTF-8",
  HOME: join(root, "home"),
  XDG_RUNTIME_DIR: join(root, "run"),
  XDG_SESSION_TYPE: "x11",
  KIWI_EL_DATA: data,
  KIWI_EL_RELAY: relayUrl,
  KIWI_EL_TEST_STORE: "1",
};

const start = (): ChildProcess => {
  const app = spawn("dbus-run-session", ["--", exe, "--no-sandbox", `--remote-debugging-port=${debugPort}`], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  for (const from of [app.stdout, app.stderr]) from.on("data", (chunk: Buffer) => appendFileSync(appLog, chunk));
  return app;
};

const running = (p: ChildProcess): boolean => p.exitCode === null && p.signalCode === null;

async function openPage(): Promise<Page> {
  const at = `http://127.0.0.1:${debugPort}`;
  await until("the app opened its page", 60_000, async () => {
    if (!running(app)) throw new Error(`the app ended (${app.exitCode ?? app.signalCode}) before it opened its page`);
    const pages = await fetch(`${at}/json`)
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

const shown = (): string[] => {
  const r = spawnSync("xdotool", ["search", "--onlyvisible", "--class", "channels"], { encoding: "utf8" });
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

let at = "the app starts and shows its window";
let page: Page | null = null;
const step = async (name: string, act: () => Promise<void>): Promise<void> => {
  at = name;
  const from = Date.now();
  await act();
  console.log(`ok  ${name} (${Date.now() - from} ms)`);
};

async function keepWhatIsThere(): Promise<void> {
  await page?.screenshot({ path: join(out, "window.png"), timeout: 10_000 }).catch((e: unknown) => console.error(`no picture of the window: ${String(e)}`));
  const tree = spawnSync("xwininfo", ["-root", "-tree"], { encoding: "utf8" });
  writeFileSync(join(out, "windows.txt"), tree.stdout ?? String(tree.error));
  if (existsSync(appLog)) cpSync(appLog, join(out, "app.log"));
  const main = join(data, "logs", "main.log");
  if (existsSync(main)) cpSync(main, join(out, "main.log"));
  for (const file of [appLog, main]) if (existsSync(file)) console.error(`--- ${file}\n${readFileSync(file, "utf8").split("\n").slice(-30).join("\n")}`);
}

const wm = spawn("openbox", [], { env, stdio: "ignore" });
const kiwi = agentCli(join(root, "agent"));
const app: ChildProcess = start();
let failed = false;

try {
  await until("openbox manages the display", 15_000, managed);
  const p = (page = await openPage());
  const win = await until("one window of Channels on the screen", 30_000, () => {
    const all = shown();
    return all.length === 1 ? all[0]! : null;
  });
  await until("the window has the keyboard", 10_000, () => focused(win));
  await pageFills(p, win);
  await p.locator(".v2").waitFor();
  const where = p.url();
  console.log(`ok  ${at}`);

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
} catch (e) {
  failed = true;
  console.error(`el-window-check: ${at}: ${e instanceof Error ? e.message : String(e)}`);
  await keepWhatIsThere();
} finally {
  spawnSync("pkill", ["-f", root]);
  if (app.pid) {
    try {
      process.kill(-app.pid, "SIGTERM");
    } catch {
      // It already ended.
    }
  }
  await until("the app ended", 15_000, () => !running(app)).catch((e: unknown) => {
    failed = true;
    console.error(`el-window-check: ${String(e)}`);
  });
  relay.kill();
  wm.kill();
  spawnSync("pkill", ["-9", "-f", root]);
  rmSync(root, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("ok: the window of the packed app does what its buttons, its bar and its links say");
process.exit(0);
