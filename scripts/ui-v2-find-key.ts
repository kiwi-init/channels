import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Checks that the find-in-channel key (Ctrl+F, ⌘F on a Mac) stays out of v2's modal sheets: with Channel settings,
Settings, New channel or the palette open it neither opens the channel's search behind them nor takes focus out of them, and
with none open it still opens the search. Then that a message found by search is jumped to once: not again after a click on another
agent, nor after a visit to another channel. Runs the demo (?demo&v2=1) in Chromium, no relay.

  bun scripts/ui-v2-find-key.ts [--dist ui/dist]

SMOKE_CHROMIUM=<path> runs on that Chromium instead of Playwright's own.`);
  process.exit(0);
}

const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const fails: string[] = [];
const SEARCH = "Search this channel";
const LEAD = "atlas";
const WORKER = "nova";
const HIT = "one real bug";

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`the page threw: ${e}`));
  const find = () => page.keyboard.press("ControlOrMeta+f");
  const searching = () => page.getByRole("combobox", { name: SEARCH }).isVisible();
  const home = async () => {
    await page.goto(`http://127.0.0.1:${server.port}/?demo&v2=1`);
    await page.locator(".v2-side").waitFor({ timeout: 15000 });
  };
  const sheets: [string, () => Promise<unknown>][] = [
    ["Channel settings", () => page.getByRole("button", { name: "Channel settings" }).click()],
    ["Settings", () => page.getByRole("navigation", { name: "Channels" }).getByRole("button", { name: "Settings" }).click()],
    ["New channel", () => page.getByRole("navigation", { name: "Channels" }).getByRole("button", { name: "New channel" }).click()],
    ["Search", () => page.keyboard.press("ControlOrMeta+k")],
  ];
  for (const [name, open] of sheets) {
    await home();
    await open();
    const sheet = page.getByRole("dialog", { name });
    await sheet.waitFor({ timeout: 10000 });
    await page.waitForTimeout(300);
    await find();
    await page.waitForTimeout(300);
    if (await searching()) fails.push(`with ${name} open, the find key opened the channel's search behind it`);
    if (!(await page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")))) fails.push(`with ${name} open, the find key took focus out of it`);
    if (!(await sheet.isVisible())) fails.push(`with ${name} open, the find key closed it`);
  }
  await home();
  await find();
  await page
    .getByRole("combobox", { name: SEARCH })
    .waitFor({ timeout: 5000 })
    .catch(() => fails.push("with no sheet open, the find key didn't open the channel's search"));

  const side = page.getByRole("navigation", { name: "Channels" });
  const agents = page.getByRole("complementary", { name: "Threads and agents" });
  const chat = (name: string) => agents.locator(".v2-agent-open", { hasText: name }).first().click();
  const found = page.locator(".v2-main article.msg", { hasText: HIT });
  const marked = () => page.evaluate(() => CSS.highlights.has("search-hit"));
  const jump = async () => {
    await home();
    await find();
    await page.getByRole("combobox", { name: SEARCH }).fill(HIT);
    await page.getByRole("listbox", { name: "Search results" }).getByRole("option").filter({ hasText: HIT }).first().click();
    await found.first().waitFor({ timeout: 10000 });
    await page.waitForFunction(() => CSS.highlights.has("search-hit"), undefined, { timeout: 10000 });
  };
  await jump();
  await chat(LEAD);
  await found
    .first()
    .waitFor({ state: "detached", timeout: 5000 })
    .catch(() => undefined);
  await page.waitForTimeout(1000);
  if (await found.count()) fails.push(`from a found message of ${WORKER}, a click on ${LEAD} led back to ${WORKER}`);
  await chat(WORKER);
  await found.first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  if (await marked()) fails.push(`coming back to ${WORKER} jumped to the found message again`);
  await jump();
  await side
    .getByRole("button", { name: /^interlinked/ })
    .first()
    .click();
  await page.locator(".v2-bar-title", { hasText: "interlinked" }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(500);
  await side.getByRole("button", { name: /^kiwi/ }).first().click();
  await page.locator(".v2-bar-title", { hasText: "kiwi" }).waitFor({ timeout: 10000 });
  await page.waitForTimeout(1000);
  if (await marked()) fails.push("coming back to a channel jumped to the message found there before");
} finally {
  await browser.close();
  void server.stop(true);
}

if (fails.length) {
  console.error(`v2 find key:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("v2 find key: stays out of modal sheets, opens search otherwise, and a found message is jumped to once");
