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
Home and End step the panel's width, a drag sets it, a double-click puts it back. Narrower than its text needs it becomes icons,
by drag or by key, and a drag out, a double-click or a key brings the full panel back at the width it had. The size is still
there after a reload. Checks the panel's real width each time, that no agent's name is cut at the narrowest, that every icon
says its name on hover and on focus and goes where its full row goes, that a low window hides nothing below the frame, that
nothing keeps moving, and that nothing throws.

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
const MIN = 220;
const MAX = 440;
const STEP = 8;
const ICONS = 53;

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
  page.setDefaultTimeout(5000);
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  await grip(page).waitFor({ timeout: 5000 });

  await both(page, START, "a first start opens the panel at its usual width");
  await page.setViewportSize({ width: 1200, height: 640 });
  const low = await page.locator(".v2").evaluate((el) => {
    const hidden = el.scrollHeight - el.clientHeight;
    el.scrollTop = 99;
    return { hidden, moved: el.scrollTop };
  });
  expect(low.hidden === 0 && low.moved === 0, `in a low window nothing hides below the frame: ${low.hidden}px, and it scrolls by ${low.moved}px`);
  await page.setViewportSize({ width: 1400, height: 900 });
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
  for (let w = MAX; w > MIN; w -= STEP) await page.keyboard.press("ArrowRight");
  await both(page, MIN, "ArrowRight stops at the narrowest its text allows");
  expect((await stored(page)) === String(MIN), "the width a key set is kept");

  await page.reload();
  await grip(page).waitFor({ timeout: 15000 });
  await both(page, MIN, "a reload opens the panel at the width the person left it");

  const cut = await rail(page).evaluate((el) =>
    [...el.querySelectorAll<HTMLElement>(".v2-agent-row .v2-rail-name")].filter((n) => n.scrollWidth > n.clientWidth && n.clientWidth < 60).map((n) => n.textContent),
  );
  expect(cut.length === 0, `at its narrowest no agent's name is cut short${cut.length ? `: ${cut.join(", ")}` : ""}`);

  await drag(page, -100);
  await both(page, MIN + 100, "dragging the grip 100px left widens the panel by 100px");
  expect((await stored(page)) === String(MIN + 100), "the width a drag set is kept");
  await grip(page).dblclick();
  await both(page, START, "a double-click puts the usual width back");
  await drag(page, -40);

  const icons = page.locator(".v2-icons");
  await drag(page, 150);
  await both(page, ICONS, "dragging narrower than the text needs leaves icons");
  expect((await icons.count()) === 1 && (await stored(page)) === String(START + 40), "the icons keep the width the panel had");
  await page.reload();
  await grip(page).waitFor({ timeout: 15000 });
  await both(page, ICONS, "a reload opens the icons again");
  await drag(page, -150);
  await both(page, START + 40, "dragging the icons out brings back the last width");
  await drag(page, 150);
  await grip(page).dblclick();
  await both(page, START + 40, "a double-click on the icons does too");

  await grip(page).focus();
  await page.keyboard.press("Enter");
  await both(page, ICONS, "Enter on the grip leaves icons");
  expect(await grip(page).evaluate((el) => el === document.activeElement), "focus stays on the grip");
  await page.keyboard.press("ArrowLeft");
  await both(page, START + 40, "ArrowLeft brings the full panel back");
  await page.keyboard.press("Home");
  await both(page, ICONS, "Home leaves icons");

  const toggle = page.locator('.v2-bar [aria-controls="v2-rail"]');
  await toggle.click();
  expect(await rail(page).isHidden(), "the panel button hides the icons");
  await toggle.click();
  await both(page, ICONS, "the panel button brings the icons back");

  const buttons = icons.locator("button");
  const tip = page.locator(".v2-icon-tip");
  const count = await buttons.count();
  await grip(page).focus();
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Tab");
    const label = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? "");
    const shown = (await tip.locator(".v2-icon-tip-name").allTextContents()).join();
    expect(
      !!label && !!shown && label.startsWith(shown) && (await buttons.nth(i).evaluate((el) => el === document.activeElement)),
      `Tab reaches icon ${i + 1} of ${count} and shows its name: ${label}`,
    );
  }
  await page.keyboard.press("Escape");
  expect((await tip.count()) === 0, "Escape closes the name");
  await buttons.last().hover();
  await tip.waitFor({ timeout: 3000 });
  expect((await tip.count()) === 1, "pointing at an icon shows its name");
  await page.mouse.move(300, 400);
  await page.waitForTimeout(400);
  const moving = await icons.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length);
  expect(moving === 0, "no mark in the icons keeps moving");

  const agentIcons = page.locator('.v2-icons [role="group"]').first().locator("button");
  const here = async () => `${await page.locator(".v2-bar-title").textContent()} / ${(await page.locator(".v2-crumb-title").allTextContents()).join()}`;
  const board = async () => {
    await rail(page).getByRole("button", { name: "Board" }).click();
    await page.locator(".v2-specs-page").waitFor();
  };
  const left = page.locator(".v2-specs-page");
  const opened: string[] = [];
  for (let i = 0; i < (await agentIcons.count()); i++) {
    await board();
    await agentIcons.nth(i).click();
    await left.waitFor({ state: "detached" });
    opened.push(await here());
  }
  await grip(page).dblclick();
  for (const [i, want] of opened.entries()) {
    await board();
    await page.locator(".v2-agent-open").nth(i).click();
    await left.waitFor({ state: "detached" });
    const got = await here();
    expect(got === want, `agent ${i + 1}'s icon opens what its row opens: ${want}${got === want ? "" : `, not ${got}`}`);
  }
} finally {
  await browser.close();
  await server.stop(true);
}

if (fails.length) {
  console.error(`\n${fails.length} failed:\n${fails.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nthe panel's grip resizes the panel, turns it into icons and back, and keeps its size, by keys, drag and double-click");
