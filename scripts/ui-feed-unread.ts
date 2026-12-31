#!/usr/bin/env bun
import type { Page } from "playwright-core";
import { frames, px, rests, topRow, wheelUp } from "./feed-place.ts";
import { sideRow } from "./drive-app.ts";
import { engineOf, openStage } from "./feed-stage.ts";

if (process.argv.includes("--help")) {
  console.log(`A channel's unread count is the lines that came while you were elsewhere, and reading them clears it.
You sit on its Board and a bot posts 3 lines in the channel: its row reads 3. You open it: the New line is above the first of them, in view,
and the count goes. Scrolled up, 2 more arrive: the view stays, the button reads 2 new messages, and a click on it ends at the bottom with nothing unread.

  bun scripts/ui-harness.ts && bun scripts/ui-feed-unread.ts [--webkit]`);
  process.exit(0);
}

const CHANNEL = "unread";
const ENGINE = engineOf(process.argv);
const SEEDS = 30;
const AWAY = 3;
const UP = 2;
const WAIT_MS = 15_000;
const SETTLE_FRAMES = 40;

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? "✓" : "✗"} ${what}`);
  if (!ok) failures.push(what);
};

const row = (page: Page) => sideRow(page, CHANNEL);

const count = (page: Page): Promise<string> =>
  row(page).evaluate((row) => {
    const badge = row.querySelector(".v2-side-count");
    return badge ? badge.textContent?.trim() || "a dot" : "";
  });

async function reads(page: Page, want: string): Promise<string> {
  const t0 = Date.now();
  let now = await count(page);
  while (now !== want && Date.now() - t0 < WAIT_MS) {
    await page.waitForTimeout(100);
    now = await count(page);
  }
  return now;
}

const said = (n: string): string => (n === "" ? "nothing" : n);

const linesAfter = (page: Page, text: string): Promise<string[]> =>
  page.evaluate((text) => {
    const rows = [...document.querySelectorAll<HTMLElement>(".v2-main .feed .feed-list > [data-seq]")];
    const at = rows.findLastIndex((row) => row.querySelector(".msg-text")?.textContent?.trim() === text);
    return rows.slice(at + 1).map((row) => `${row.dataset.seq} "${(row.querySelector(".msg-text")?.textContent ?? row.textContent ?? "").trim().slice(0, 40)}"`);
  }, text);

interface NewLine {
  shown: boolean;
  inView: boolean;
  next: string;
  under: number;
}

const newLine = (page: Page): Promise<NewLine> =>
  page.evaluate(() => {
    const feed = document.querySelector<HTMLElement>(".v2-main .feed");
    const line = feed?.querySelector<HTMLElement>(".feed-new");
    const box = document.querySelector(".v2-main .compose")?.getBoundingClientRect();
    if (!feed || !line || !box) return { shown: false, inView: false, next: "", under: 0 };
    const at = line.getBoundingClientRect();
    const under = [...feed.querySelectorAll<HTMLElement>(".feed-list > [data-seq]")].filter((row) => line.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    return { shown: true, inView: at.top >= feed.getBoundingClientRect().top && at.bottom <= box.top, next: under[0]?.querySelector(".msg-text")?.textContent?.trim() ?? "", under: under.length };
  });

const stage = await openStage(CHANNEL, ENGINE, SEEDS);
try {
  const { page } = stage;
  await page.locator("#v2-rail").getByRole("button", { name: "Board" }).click();
  await page.locator(".v2-main .feed").waitFor({ state: "detached", timeout: 15_000 });
  const quiet = await count(page);

  for (let i = 1; i <= AWAY; i++) await stage.bot(`news ${i}`);
  const away = await reads(page, String(AWAY));
  check(quiet === "" && away === String(AWAY), `sitting on the Board, ${AWAY} lines posted in the chat show as ${AWAY} on its row (it read ${said(quiet)} before, ${said(away)} after)`);

  await row(page).click();
  await page
    .locator(".v2-main article.msg")
    .filter({ hasText: `news ${AWAY}` })
    .first()
    .waitFor({ timeout: 15_000 });
  await frames(page, SETTLE_FRAMES);
  const line = await newLine(page);
  check(
    line.shown && line.inView && line.next === "news 1" && line.under === AWAY,
    `opening it puts the New line in view, right above the first unread line, with the ${AWAY} unread under it (${line.shown ? `${line.inView ? "in view" : "out of view"}, above "${line.next}", ${line.under} under it` : "no New line"})`,
  );
  const read = await reads(page, "");
  check(read === "", `reading them clears the count on the channel's row (it reads ${said(read)})`);

  const home = await rests(page, (p) => p.pill === "");
  await wheelUp(page, 400);
  const before = await rests(page, () => true, 10_000);
  const reading = await topRow(page, null);
  for (let i = 1; i <= UP; i++) await stage.bot(`later news ${i}`);
  const want = `${UP} new messages`;
  const told = await page
    .waitForFunction((want) => document.querySelector(".v2-main .feed-jump")?.textContent?.includes(want), want, { timeout: WAIT_MS })
    .then(() => true)
    .catch(() => false);
  const after = await rests(page, () => true, 10_000);
  const still = await topRow(page, reading.seq);
  check(
    before.under > 100 && told,
    `scrolled up, with the last line ${px(before.under)} under the view, ${UP} lines arrive and the button reads ${want} (it reads "${after.pill}"; the rows after "news ${AWAY}" are ${(await linesAfter(page, `news ${AWAY}`)).join(", ") || "none"})`,
  );
  check(Math.abs(still.top - reading.top) <= 2, `and the row at the top of the view stays on its pixel (row ${reading.seq} was ${px(reading.top)} from the top, now ${px(still.top)})`);

  await page.locator(".v2-main .feed-jump").click();
  const end = await rests(page, (p) => p.pill === "" && Math.abs(p.under - home.under) <= 2, WAIT_MS);
  const left = await reads(page, "");
  check(
    end.pill === "" && Math.abs(end.under - home.under) <= 2 && left === "",
    `a click on it ends at the bottom with the button gone and nothing unread on the channel's row (the last line is ${px(end.under - home.under)} from the bottom line's place, the button reads "${end.pill}", the row reads ${said(left)})`,
  );
  for (const e of stage.threw) check(false, `the page threw: ${e}`);
} finally {
  await stage.close();
}
if (failures.length) {
  console.error(`\nunread counts are wrong, in ${ENGINE}: ${failures.join("; ")}`);
  process.exit(1);
}
console.log(`\nunread counts are the lines that came while you were away, and reading clears them, in ${ENGINE}`);
