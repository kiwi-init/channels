#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { composer, newChat, openApp, say } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";

const DIST = harnessDist(process.argv.find((a) => a.startsWith("--dist="))?.slice(7));
const ENGINE = process.argv.includes("--webkit") ? "webkit" : "chromium";
const LINES = ["the first line, alpha", "the second line, beta", "the third line, gamma"];
const LOST = "a line written with the relay away";
const SAVED_MS = 4_000;

const data = mkdtempSync(join(tmpdir(), "kiwi-doc-hidden-"));
mkdirSync(join(data, "relay"));
const { relay, port } = await startLocalRelay(join(data, "relay"), DIST, { rateLimits: false });
const browser = await (
  ENGINE === "webkit" ? webkit.launch() : chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined, args: ["--disable-features=LocalNetworkAccessChecks"] })
).catch((err: unknown) => {
  relay.kill();
  throw err;
});

const failures: string[] = [];
const check = (what: string, why: string | null): void => {
  if (why) failures.push(`${what}: ${why}`);
  console.log(`${why ? "✗" : "✓"} ${what}${why ? `: ${why}` : ""}`);
};

const rows = (page: Page, text: string) => page.locator(".v2-main article.msg", { hasText: text });

interface Blocks {
  docs: number;
  hidden: number;
  hiddenWithChildren: number;
  shown: { text: string; children: number }[];
}

const blocksOf = (page: Page): Promise<Blocks> =>
  page.evaluate(() => {
    const all = [...document.querySelectorAll<HTMLElement>(".v2-main .thread-doc section.blk")];
    const hidden = all.filter((b) => b.classList.contains("is-hidden"));
    return {
      docs: document.querySelectorAll(".v2-main .thread-doc").length,
      hidden: hidden.length,
      hiddenWithChildren: hidden.filter((b) => b.childElementCount > 0 && !b.classList.contains("is-empty")).length,
      shown: all.filter((b) => !b.classList.contains("is-hidden")).map((b) => ({ text: b.textContent ?? "", children: b.childElementCount })),
    };
  });

function fromDisk(path: string): string | null {
  const file = join(DIST, normalize(path === "/" || !path.includes(".") ? "index.html" : path));
  return file.startsWith(DIST) && existsSync(file) && statSync(file).isFile() ? file : null;
}

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let down = false;
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const file = down && req.method() === "GET" && !url.pathname.startsWith("/v1/") ? fromDisk(decodeURIComponent(url.pathname)) : null;
    if (file) return route.fulfill({ path: file });
    return route.continue();
  });
  const page = await context.newPage();
  const threw: string[] = [];
  await pageErrors(page, (e) => threw.push(e));
  await openApp(page, `http://127.0.0.1:${port}/`);
  await newChat(page, "hidden-blocks", data);

  for (const line of LINES) {
    await say(page, line);
    await rows(page, line).first().waitFor({ timeout: 30000 });
  }
  await page.waitForTimeout(1500);
  const sent = await blocksOf(page);
  check("once every line shows in the feed, the doc leaves no block on the page", sent.hidden === 0 ? null : `${sent.hidden} hidden blocks for ${LINES.length} lines`);
  check("the doc shows no second copy of a sent line", sent.shown.some((b) => LINES.some((l) => b.text.includes(l))) ? `it shows ${JSON.stringify(sent.shown.map((b) => b.text.slice(0, 40)))}` : null);

  const selected = await page.evaluate(() => {
    const main = document.querySelector(".v2-main");
    const sel = getSelection();
    if (!main || !sel) return "";
    sel.selectAllChildren(main);
    const text = sel.toString();
    sel.removeAllRanges();
    return text;
  });
  for (const line of LINES) {
    const times = selected.split(line).length - 1;
    check(`selecting the whole conversation takes "${line}" once`, times === 1 ? null : `${times} times`);
  }

  down = true;
  relay.kill();
  await new Promise((done) => relay.once("exit", done));
  await rows(page, LINES[0]!).first().hover();
  await rows(page, LINES[0]!).first().locator('button[aria-label="Reply"]').dispatchEvent("click");
  await say(page, LOST);
  const failed = rows(page, LOST).locator(".msg-failed");
  await failed.first().waitFor({ timeout: 90_000 });
  const whileFailed = await blocksOf(page);
  check("the failed line is in the feed, so the doc leaves no block for it either", whileFailed.docs === 1 && whileFailed.hidden + whileFailed.shown.length === 0 ? null : JSON.stringify(whileFailed));
  const replies = page.locator(".v2-main .compose-reply", { hasText: LINES[0]! });
  check("the reply bar is gone once the line was sent", (await replies.count()) === 0 ? null : "it is still there");
  await failed.first().getByRole("button", { name: "Back to draft" }).click();
  await rows(page, LOST).first().waitFor({ state: "detached", timeout: 15000 });
  await page.waitForTimeout(1000);
  const back = await blocksOf(page);
  const inBox = await composer(page).inputValue();
  check("Back to draft puts the text into the message box", inBox === LOST ? null : `the box holds ${JSON.stringify(inBox)}`);
  check("the message box still answers the message the line answered", (await replies.count()) === 1 ? null : "it shows no reply");
  check("the doc keeps no block, hidden or shown", back.docs === 1 && back.hidden + back.shown.length === 0 ? null : JSON.stringify(back));
  for (const line of LINES) check(`"${line}" still shows once in the feed`, (await rows(page, line).count()) === 1 ? null : `${await rows(page, line).count()} rows`);
  await page.waitForTimeout(SAVED_MS);
  await page.reload();
  await composer(page).waitFor({ timeout: 30000 });
  await replies.waitFor({ timeout: 15000 }).catch(() => {
    // The check below says that it isn't there.
  });
  const kept = await composer(page).inputValue();
  check("after a restart the words are still in the message box", kept === LOST ? null : `the box holds ${JSON.stringify(kept)}`);
  const again = await rows(page, LOST).allInnerTexts();
  check("after a restart the line is nowhere else", again.length === 0 ? null : `the feed shows ${JSON.stringify(again)}`);
  check("after a restart it still answers the same message", (await replies.count()) === 1 ? null : "it shows no reply");
  await page.locator(".v2-main .compose-reply button").first().click();
  await replies.waitFor({ state: "detached", timeout: 5000 });
  await page.reload();
  await composer(page).waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  check("a cancelled reply stays cancelled after a restart", (await replies.count()) === 0 && (await composer(page).inputValue()) === LOST ? null : "it is back, or the words are gone");
  check("the page never threw", threw.length ? threw.join("; ") : null);
} finally {
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}
if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\ndoc hidden blocks: ok");
