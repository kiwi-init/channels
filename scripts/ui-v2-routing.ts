import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Drives the routing page's hand of cards on the demo (no relay): Enter and Space deal and take back the picked
role on a card, a tap does the same, a drag onto a role deals the card there, and Escape mid-drag drops nothing and
leaves Channel settings open.

  bun scripts/ui-v2-routing.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium`);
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

const NONE = "Not dealt yet";
const pressed = async (card: Locator) => (await card.getAttribute("aria-pressed")) === "true";
const where = async (card: Locator) => (await card.locator(".v2-hand-card-where").innerText()).trim();
const settle = (page: Page) => page.waitForTimeout(400);

const drag = async (page: Page, card: Locator, to: Locator, cancel: boolean) => {
  const from = (await card.boundingBox())!;
  const spot = (await to.boundingBox())!;
  const x0 = from.x + from.width / 2;
  const y0 = from.y + from.height / 2;
  const x1 = spot.x + spot.width / 2;
  const y1 = spot.y + spot.height / 2;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * i) / 10);
  await page.waitForTimeout(200);
  if (cancel) await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.waitForTimeout(600);
};

try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  const open = async () => {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=channel-settings-routing&v2=1`);
    await page.getByRole("group", { name: "Your agents" }).waitFor({ timeout: 15000 });
  };

  await open();
  const cards = page.getByRole("group", { name: "Your agents" }).getByRole("button");
  const count = await cards.count();
  expect(count > 1, `the hand deals a card per agent and harness (${count})`);
  const first = cards.first();
  expect(!(await pressed(first)) && (await where(first)) === NONE, "a card starts out not dealt");

  await first.focus();
  await page.keyboard.press("Enter");
  await settle(page);
  expect((await pressed(first)) && (await where(first)) !== NONE, "Enter deals the picked role to the focused card");
  await page.keyboard.press("Space");
  await settle(page);
  expect(!(await pressed(first)) && (await where(first)) === NONE, "Space takes it back");

  const top = cards.last();
  await top.click();
  await settle(page);
  expect(await pressed(top), "a tap on a card deals the picked role to it");
  await top.click();
  await settle(page);
  expect(!(await pressed(top)), "a second tap takes it back");

  await open();
  const spots = page.locator("[data-spot]");
  const role = spots.nth(1);
  const name = (await role.getAttribute("data-spot")) ?? "";
  expect((await spots.count()) > 1 && name !== "", `the page shows roles to deal into (${await spots.count()})`);
  const card = cards.last();
  const before = await where(card);
  expect(!before.toLowerCase().includes(name.toLowerCase()), `the dragged card starts outside ${name} (${before})`);
  await drag(page, card, role, true);
  expect((await where(card)) === before, "Escape mid-drag drops the card nowhere");
  expect(await page.getByRole("dialog", { name: "Channel settings" }).isVisible(), "Escape mid-drag leaves Channel settings open");
  await drag(page, card, role, false);
  expect((await where(card)).toLowerCase().includes(name.toLowerCase()), `a card dragged onto ${name} is dealt there`);
} finally {
  await browser.close();
  server.stop(true);
}

if (fails.length) {
  console.error(`\nv2 routing check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 routing check passed");
