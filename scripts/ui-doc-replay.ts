#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { chatOpen, composer, goHome, newChat, openApp, SEND, switchTo, type Kiwi } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";

const DIST = harnessDist(process.argv.find((a) => a.startsWith("--dist="))?.slice(7));
const ENGINE = process.argv.includes("--chromium") ? "chromium" : "webkit";
const ROUNDS = Number(process.argv.find((a) => a.startsWith("--rounds="))?.slice(9) ?? 3);
const TYPED = "Salve mister :)";
const BACKS = 6;
const KEY_MS = 100;
const POST_MS = 700;
const WATCH_MS = 3000;
const SECOND = process.argv.includes("--second-window");
const REMOUNT = process.argv.includes("--remount");
const SLEEPER = process.argv.includes("--sleeper") || process.argv.includes("--sleeper-drop");
const DROP = process.argv.includes("--sleeper-drop");
const sleeper = { asleep: false, held: [] as (() => void)[], drop: [] as (() => void)[] };

const data = mkdtempSync(join(tmpdir(), "kiwi-doc-replay-"));
mkdirSync(join(data, "relay"));
const { relay, port } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false });
const BASE = `http://127.0.0.1:${port}/`;
const browser = ENGINE === "webkit" ? await webkit.launch() : await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const errors: string[] = [];
let posting = true;
let posted = 0;

async function poster(kiwi: Kiwi): Promise<void> {
  while (posting) {
    const n = ++posted;
    void kiwi(["-c", "replay", "--as", "bot", "send", "--to", "#general", `Agent line ${n}: the build is still running, step ${n} of many.`]).catch((e: unknown) => errors.push(String(e)));
    await Bun.sleep(POST_MS);
  }
}

async function lines(page: Page, tag: string): Promise<string[]> {
  return page.evaluate((t) => {
    const rows = [...document.querySelectorAll<HTMLElement>(".v2-main article.msg, .v2-main .thread-doc section.blk:not(.is-hidden)")];
    return rows.flatMap((r) => {
      const at = r.innerText.indexOf(t);
      return at < 0 ? [] : [r.innerText.slice(at).split("\n")[0]!.trim()];
    });
  }, tag);
}

let other: Page | null = null;

async function openOther(page: Page): Promise<Page> {
  const next = await page.context().newPage();
  if (SLEEPER)
    await next.routeWebSocket(/.*/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => (sleeper.asleep ? sleeper.held.push(() => server.send(m)) : server.send(m)));
      server.onMessage((m) => (sleeper.asleep ? sleeper.held.push(() => ws.send(m)) : ws.send(m)));
      sleeper.drop.push(() => void ws.close().catch(() => undefined));
    });
  await openApp(next, BASE);
  await switchTo(next, "replay");
  await chatOpen(next);
  await next.waitForTimeout(1000);
  await goHome(next);
  await next.waitForTimeout(300);
  await switchTo(next, "replay");
  await chatOpen(next);
  await next.waitForTimeout(500);
  console.log("ok  a second window of the same person went to Home and back, its doc already synced");
  return next;
}

async function round(page: Page, i: number): Promise<string | null> {
  const tag = `Round ${i}: `;
  const typed = `${tag}${TYPED}`;
  const want = typed.slice(0, typed.length - BACKS);
  const area = composer(page);
  await area.click();
  if (SECOND && !other) {
    other = await openOther(page);
    await area.click();
  }
  if (SLEEPER) {
    await page.keyboard.type(typed.slice(0, tag.length + 2), { delay: KEY_MS });
    await page.waitForTimeout(800);
    sleeper.asleep = true;
    if (DROP) for (const close of sleeper.drop.splice(0)) close();
    await page.keyboard.type(typed.slice(tag.length + 2), { delay: KEY_MS });
  } else await page.keyboard.type(typed, { delay: KEY_MS });
  if (REMOUNT) {
    await goHome(page);
    await page.waitForTimeout(300);
    await switchTo(page, "replay");
    await chatOpen(page);
    await area.click();
    await page.keyboard.press("End");
  }
  for (let k = 0; k < BACKS; k++) await page.keyboard.press("Backspace", { delay: KEY_MS });
  const kept = await area.inputValue();
  await page.keyboard.press(SEND);
  if (SLEEPER) {
    sleeper.asleep = false;
    for (const send of sleeper.held.splice(0)) send();
  }
  const windows = other ? [page, other] : [page];
  const seen: string[] = [];
  const until = Date.now() + WATCH_MS;
  let last: string[][] = [];
  let off = false;
  while (Date.now() < until) {
    last = await Promise.all(windows.map((w) => lines(w, tag)));
    off ||= last.some((l) => l.length > 1 || l.some((t) => t !== want));
    const now = last.map((l, w) => `${w ? "B" : "A"} ${JSON.stringify(l)}`).join(", ");
    if (seen.at(-1) !== now) seen.push(now);
    await page.waitForTimeout(50);
  }
  if (process.env.REPLAY_DEBUG) await page.screenshot({ path: process.env.REPLAY_DEBUG });
  const why =
    kept !== want
      ? `round ${i}: after ${BACKS} Backspaces the composer held ${JSON.stringify(kept)}, wanted ${JSON.stringify(want)}`
      : !off && last.every((l) => l.length === 1)
        ? null
        : `round ${i}: after sending, the windows showed ${seen.join(" → ")}, wanted one ${JSON.stringify(want)} in each`;
  return why;
}

let failed = 0;
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await pageErrors(page, (e) => errors.push(`page: ${e}`));
  await openApp(page, BASE);
  const kiwi = await newChat(page, "replay", data);
  console.log("ok  the agent is in; it posts into the channel every 0.7 s while the person types");
  if (SLEEPER) other = await openOther(page);
  void poster(kiwi);
  await page.waitForTimeout(2000);
  for (let i = 1; i <= ROUNDS; i++) {
    const why = await round(page, i);
    if (why) failed++;
    console.log(
      why ? `✗ ${why}` : `✓ round ${i}: "${TYPED}" then ${BACKS} Backspaces in the composer sends "${TYPED.slice(0, TYPED.length - BACKS)}", shown once in every window while agent lines arrive`,
    );
  }
} finally {
  posting = false;
  await Bun.sleep(1500);
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
for (const e of errors.slice(0, 5)) console.log(`note: ${e}`);
if (failed) {
  console.error(`${failed} of ${ROUNDS} rounds lost, doubled or changed the line sent from the composer, in ${ENGINE}`);
  process.exitCode = 1;
}
