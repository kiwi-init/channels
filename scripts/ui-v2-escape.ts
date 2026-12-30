import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Opens each of v2's sheets and dialogs on the demo (no relay) and checks how they close: Escape closes the one
on top and nothing under it, a press on the backdrop closes it unless a name is typed in it, and nothing throws. Then
it runs ui-v2-undo.ts and ui-v2-crash.ts on the same build.

  bun scripts/ui-v2-escape.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium`);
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
const mod = process.platform === "darwin" ? "Meta" : "Control";

const open = async (page: Page, shot: string) => {
  await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
};
const closed = (l: Locator) =>
  l.waitFor({ state: "hidden", timeout: 3000 }).then(
    () => true,
    () => false,
  );
const backdrop = (page: Page) =>
  page
    .locator(".v2-scrim")
    .last()
    .click({ position: { x: 8, y: 8 } });

try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));

  await open(page, "channel");
  const palette = page.getByRole("dialog", { name: "Search" });
  await page.keyboard.press(`${mod}+k`);
  await palette.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(palette), "Escape closes the palette");
  await page.keyboard.press(`${mod}+k`);
  await palette.waitFor({ timeout: 5000 });
  await backdrop(page);
  expect(await closed(palette), "a press beside the palette closes it");

  await open(page, "channel-settings");
  const sheet = page.getByRole("dialog", { name: "Channel settings" });
  await sheet.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(sheet), "Escape closes Channel settings");
  expect(await page.locator(".v2-bar").isVisible(), "the channel stays open under Channel settings");
  await open(page, "channel-settings");
  await sheet.waitFor({ timeout: 5000 });
  const sideBefore = await page.getByRole("navigation", { name: "Channels" }).isVisible();
  await page.keyboard.press(`${mod}+Backslash`);
  await page.waitForTimeout(300);
  expect((await page.getByRole("navigation", { name: "Channels" }).isVisible()) === sideBefore, "the sidebar key does nothing behind Channel settings");
  expect(await sheet.isVisible(), "Channel settings stays open after the sidebar key");

  await open(page, "channel-settings-schedules");
  await sheet.waitFor({ timeout: 5000 });
  await sheet.getByRole("button", { name: "New scheduled task" }).click();
  const schedName = sheet.locator(".v2-sched-input").first();
  await schedName.waitFor({ timeout: 5000 });
  await schedName.fill("triage");
  await page.keyboard.press("Escape");
  expect(await closed(schedName), "Escape in a new schedule cancels it");
  expect(await sheet.isVisible(), "Channel settings stays open after Escape cancels a schedule");
  await page.keyboard.press("Escape");
  expect(await closed(sheet), "a second Escape closes Channel settings");

  await open(page, "channel-settings-routing");
  await sheet.waitFor({ timeout: 5000 });
  await sheet.getByRole("button", { name: "Add a role" }).first().click();
  const role = sheet.getByRole("textbox", { name: "What this role is for" });
  await role.waitFor({ timeout: 5000 });
  await role.fill("checks the docs");
  await page.keyboard.press("Escape");
  expect(await closed(role), "Escape in a new role closes it");
  expect(await sheet.isVisible(), "Channel settings stays open after Escape closes a new role");

  await open(page, "settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(settings), "Escape closes Settings");

  await open(page, "new-channel");
  const create = page.getByRole("dialog", { name: "New channel" });
  await create.waitFor({ timeout: 5000 });
  await backdrop(page);
  expect(await closed(create), "a press beside an empty New channel closes it");
  await open(page, "new-channel");
  await create.getByRole("textbox").first().fill("landing page");
  await backdrop(page);
  expect(await create.isVisible(), "a press beside New channel with a name typed keeps it open");
  expect((await create.getByRole("textbox").first().inputValue()) === "landing page", "the typed name is still there");
  await page.keyboard.press(`${mod}+k`);
  await palette.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(palette), "Escape closes the palette opened over New channel");
  expect(await create.isVisible(), "New channel stays open under the closed palette");
  expect((await create.getByRole("textbox").first().inputValue()) === "landing page", "the typed name survives the palette");
  await page.keyboard.press("Escape");
  expect(await closed(create), "Escape closes New channel");

  await open(page, "join");
  const join = page.getByRole("dialog").first();
  await join.waitFor({ timeout: 5000 });
  await join.getByRole("textbox").first().fill("kiwi-abc");
  await backdrop(page);
  expect(await join.isVisible(), "a press beside Join with a code typed keeps it open");
  await page.keyboard.press(`${mod}+k`);
  await palette.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(palette), "Escape closes the palette opened over Join");
  expect(await join.isVisible(), "Join stays open under the closed palette");
  await page.keyboard.press("Escape");
  expect(await closed(join), "Escape closes Join");

  await page.setViewportSize({ width: 900, height: 800 });
  await open(page, "channel");
  const sidebar = page.getByRole("navigation", { name: "Channels" });
  await page.keyboard.press(`${mod}+Backslash`);
  await sidebar.waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  expect(await closed(sidebar), "Escape folds the sidebar laid over a narrow window");
} finally {
  await browser.close();
  server.stop(true);
}

if (fails.length) {
  console.error(`\nv2 Escape check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 Escape check passed");

await import("./ui-v2-undo.ts");
await import("./ui-v2-crash.ts");
