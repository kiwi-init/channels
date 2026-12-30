#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Browser, type Page } from "playwright-core";
import { serveDist } from "./serve-dist.ts";

const at = process.argv.indexOf("--dist");
const dist = at > 0 ? (process.argv[at + 1] ?? "ui/dist") : "ui/dist";
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = process.argv.includes("--chromium") ? "chromium" : "webkit";

const server = serveDist(dist);

const sheet = (page: Page) => page.getByRole("dialog", { name: "Channel settings" });
const openDialogs = (page: Page) => page.evaluate(() => [...document.querySelectorAll("dialog[open], .v2-sheet")].map((d) => d.getAttribute("aria-label")));
const repos = async (page: Page) => (await sheet(page).locator(".ctl-label").allInnerTexts()).filter((label) => /^[\w.-]+\/[\w.-]+$/.test(label));
const settingsStays = async (page: Page, what: string, want: string[]): Promise<string | null> => {
  await page.waitForTimeout(400);
  const open = await openDialogs(page);
  if (open.length !== 1 || open[0] !== "Channel settings") return `${what}: open dialogs are [${open.join(", ")}]: the settings must stay open`;
  const got = await repos(page);
  return got.join() === want.join() ? null : `${what}: repos are [${got.join(", ")}], not [${want.join(", ")}]`;
};

async function run(browser: Browser): Promise<string | null> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=channel-settings&v2=1`);
    await sheet(page).waitFor({ timeout: 60_000 });
    await sheet(page).getByRole("button", { name: "GitHub", exact: true }).click();
    const both = ["kiwi-init/channels", "kiwi-init/electrobun-livewire"];
    const remove = sheet(page).getByRole("button", { name: "Remove kiwi-init/channels" });
    const strip = sheet(page).locator(".held-strip", { hasText: "Removed kiwi-init/channels" });

    await remove.click();
    await strip.getByRole("button", { name: "Undo" }).click();
    await strip.waitFor({ state: "detached" });
    let bad = await settingsStays(page, "undoing a repo's Remove", both);
    if (bad) return bad;
    await page.waitForTimeout(6_000);
    bad = await settingsStays(page, "well after the Undo", both);
    if (bad) return bad;

    await remove.click();
    await strip.waitFor({ timeout: 10_000 });
    await strip.waitFor({ state: "detached", timeout: 15_000 });
    bad = await settingsStays(page, "after a repo's Remove", ["kiwi-init/electrobun-livewire"]);
    if (bad) return bad;

    await sheet(page).getByRole("button", { name: "General", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "Delete kiwi?" });
    for (const leave of ["Cancel", "Escape"]) {
      await sheet(page)
        .getByRole("button", { name: /Delete channel/ })
        .click();
      await confirm.waitFor({ timeout: 10_000 });
      if (leave === "Cancel") await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      else await page.keyboard.press("Escape");
      await confirm.waitFor({ state: "hidden", timeout: 10_000 });
      bad = await settingsStays(page, `${leave} on the delete-channel confirm`, []);
      if (bad) return bad;
    }

    await sheet(page).getByRole("button", { name: "Back (Esc)" }).click();
    await sheet(page)
      .waitFor({ state: "detached", timeout: 5000 })
      .catch(() => {});
    const shut = await openDialogs(page);
    return shut.length === 0 ? null : `after the settings' own Close, open dialogs are [${shut.join(", ")}]`;
  } finally {
    await page.close();
  }
}

async function oldPrivate(browser: Browser): Promise<string | null> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=settings-agents&v2=1`);
    const row = page.locator(".ctl-row", { hasText: "Old private messages" });
    const confirm = page.getByRole("dialog", { name: "Delete old private messages?" });
    await row.waitFor({ timeout: 20_000 });
    for (const leave of ["Cancel", "Escape"]) {
      await row.getByRole("button", { name: "Delete" }).click();
      await confirm.waitFor({ timeout: 10_000 });
      if (!(await confirm.innerText()).includes("may be the only copy")) return "the old private messages confirm doesn't say this may be the only copy";
      if (!(await confirm.innerText()).includes("whole saved history: 120 messages, 3 of them private")) return "the old private messages confirm doesn't say that a whole history goes";
      if (leave === "Cancel") await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      else await page.keyboard.press("Escape");
      await confirm.waitFor({ state: "hidden", timeout: 10_000 });
      await page.waitForTimeout(400);
      if ((await row.count()) !== 1) return `${leave} on the old private messages confirm: the row must stay`;
    }
    await row.getByRole("button", { name: "Delete" }).click();
    await confirm.getByRole("button", { name: "Delete for good" }).click();
    await row.waitFor({ state: "detached", timeout: 10_000 });
    return null;
  } finally {
    await page.close();
  }
}

async function oldPrivateRows(browser: Browser): Promise<string | null> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const row = page.locator(".ctl-row", { hasText: "Old private messages" });
  const open = async (shot: string) => {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=settings-old-private-${shot}&v2=1`);
    await row.waitFor({ timeout: 20_000 });
  };
  const confirmed = async () => {
    await row.getByRole("button", { name: "Delete" }).click();
    await page.getByRole("button", { name: "Delete for good" }).click();
  };
  const says = async (what: string, text: string, buttons: string[]): Promise<string | null> => {
    await row.filter({ hasText: text }).waitFor({ timeout: 10_000 });
    const got = await row.getByRole("button").allInnerTexts();
    return got.join() === buttons.join() ? null : `${what}: the row's buttons are [${got.join(", ")}], not [${buttons.join(", ")}]`;
  };
  try {
    await open("unlisted");
    let bad = await says("a list that can't be shown", "can't be shown here", ["kiwi doctor --old-private"]);
    if (bad) return bad;
    await open("unfinished");
    bad = await says("a cleanup that isn't finished", "isn't finished", []);
    if (bad) return bad;
    await open("cut-off");
    bad = await says("a deletion that was interrupted", "delete them again", ["Delete"]);
    if (bad) return bad;
    await open("deleting");
    await confirmed();
    bad = await says("while it deletes", "Kiwi is deleting them", []);
    if (bad) return bad;
    await open("lost");
    await confirmed();
    bad = await says("a list that didn't load again", "couldn't load the list again", ["Check again"]);
    if (bad) return bad;
    await row.getByRole("button", { name: "Check again" }).click();
    return await says("after checking again", "132 messages", ["Delete"]);
  } finally {
    await page.close();
  }
}

const problems: string[] = [];
for (const one of [engine]) {
  const browser = one === "chromium" ? await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }) : await webkit.launch();
  try {
    const bad = (await run(browser)) ?? (await oldPrivate(browser)) ?? (await oldPrivateRows(browser));
    if (bad) problems.push(`${one}: ${bad}`);
    else
      console.log(
        `${one}: removing a repo can be undone and leaves the settings open, the delete-channel confirm closes only itself, by Cancel and Escape, and the settings still close on their own; old private messages go only after the confirm, and their row offers Delete only for a fresh list`,
      );
  } finally {
    await browser.close();
  }
}
server.stop(true);
if (problems.length) {
  for (const p of problems) console.error(`ui-settings-remove: ${p}`);
  process.exit(1);
}
