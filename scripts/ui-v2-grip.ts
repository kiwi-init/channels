import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Drives the grip between a v2 channel and its side panel on the demo (no relay), the way a person does: arrow keys,
Home and End step the panel's width, a drag sets it, a double-click puts it back, a drag past the edge or Enter folds the panel
away, and the width a person chose is still there after a reload. Checks the panel's real width each time, not only the grip's
value, and that nothing throws.

  bun scripts/ui-v2-grip.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium`);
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
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

const START = 232;
const MIN = 120;
const MAX = 440;
const STEP = 8;

const grip = (page: Page) => page.getByRole("separator", { name: "Resize the panel" });
const rail = (page: Page) => page.locator("#v2-rail");
const value = async (page: Page): Promise<number> => Number(await grip(page).getAttribute("aria-valuenow"));
const stored = (page: Page): Promise<string | null> => page.evaluate(() => localStorage.getItem("kiwi:v2:column"));

async function settledWidth(page: Page): Promise<number> {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const box = await rail(page).boundingBox();
    const now = Math.round(box?.width ?? 0);
    if (now === last) return now;
    last = now;
    await page.waitForTimeout(60);
  }
  return last;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

async function both(page: Page, want: number, what: string): Promise<void> {
  const v = await value(page);
  const w = await settledWidth(page);
  expect(v === want && near(w, want), `${what}: the grip says ${v} and the panel is ${w}px wide (want ${want})`);
}

async function drag(page: Page, dx: number): Promise<void> {
  const box = await grip(page).boundingBox();
  if (!box) throw new Error("the grip isn't on screen");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x + (dx * i) / 8, y);
  await page.mouse.up();
}

try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  await grip(page).waitFor({ timeout: 5000 });

  await both(page, START, "a first start opens the panel at its usual width");
  await grip(page).focus();
  await page.keyboard.press("ArrowLeft");
  await both(page, START + STEP, "ArrowLeft widens the panel one step");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await both(page, START - STEP, "ArrowRight narrows it one step at a time");
  await page.keyboard.press("End");
  await both(page, MAX, "End opens it to its widest");
  await page.keyboard.press("ArrowLeft");
  await both(page, MAX, "ArrowLeft at the widest stays there");
  await page.keyboard.press("Home");
  await both(page, MIN, "Home takes it to its narrowest");
  expect((await stored(page)) === String(MIN), "the width a key set is kept");

  await page.reload();
  await grip(page).waitFor({ timeout: 15000 });
  await both(page, MIN, "a reload opens the panel at the width the person left it");

  await drag(page, -100);
  await both(page, MIN + 100, "dragging the grip 100px left widens the panel by 100px");
  expect((await stored(page)) === String(MIN + 100), "the width a drag set is kept");
  await grip(page).dblclick();
  await both(page, START, "a double-click puts the usual width back");

  await drag(page, START);
  expect(await rail(page).isHidden(), "dragging the grip past the panel's edge folds the panel away");
  expect((await stored(page)) === String(START), "folding by drag keeps the width it had");
  const toggle = page.locator('.v2-bar [aria-controls="v2-rail"]');
  await toggle.click();
  await rail(page).waitFor({ timeout: 3000 });
  await both(page, START, "the panel button brings it back at the width it had");

  await grip(page).focus();
  await page.keyboard.press("Enter");
  expect(await rail(page).isHidden(), "Enter on the grip folds the panel away");
  expect(await toggle.evaluate((el) => el === document.activeElement), "focus moves to the panel button, so the keyboard isn't lost");
} finally {
  await browser.close();
  await server.stop(true);
}

if (fails.length) {
  console.error(`\n${fails.length} failed:\n${fails.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nthe panel's grip resizes, keeps and folds the panel by keys, drag and double-click");
