import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Drives a channel's Memory tab on the demo (no relay) by keys alone and checks where focus lands: cancelling a
new note returns it to "New note", saving one moves it to the saved note, and forgetting a note moves it to the next one,
never to the page behind the sheet.

  bun scripts/ui-v2-memory-focus.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium`);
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

const focused = (page: Page) =>
  page.evaluate(() => {
    const at = document.activeElement;
    return { cls: at?.className ?? "", text: at?.textContent ?? "" };
  });
const settled = (page: Page, cls: string) =>
  page
    .waitForFunction((c) => document.activeElement?.classList.contains(c) ?? false, cls, { timeout: 3000 })
    .then(
      () => true,
      () => false,
    );

try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel-settings-memory&v2=1`);
  await page.locator(".v2-mem").waitFor({ timeout: 15000 });
  const sheet = page.locator(".v2-mem");
  const heads = sheet.locator(".v2-mem-head");

  await sheet.locator(".v2-mem-new").focus();
  await page.keyboard.press("Enter");
  expect(await settled(page, "v2-mem-name"), "New note puts focus in its topic");
  await page.keyboard.press("Escape");
  expect(await settled(page, "v2-mem-new"), "Escape on a new note returns focus to New note");
  expect(await sheet.isVisible(), "Escape on a new note leaves the sheet open");

  await sheet.locator(".v2-mem-new").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.type("focus probe");
  await page.keyboard.press("Tab");
  await page.keyboard.type("a note saved by keys");
  await sheet.locator("form.v2-mem-note button[type=submit]").focus();
  await page.keyboard.press("Enter");
  expect(await settled(page, "v2-mem-head"), "saving a new note moves focus to a note");
  const saved = await focused(page);
  expect(saved.cls.includes("v2-mem-head") && saved.text.includes("focus-probe"), "saving a new note moves focus to that note");

  const before = await heads.count();
  const forgetting = (await focused(page)).text;
  await sheet.locator(".v2-mem-note.is-open .v2-rail-act").first().focus();
  await page.keyboard.press("Enter");
  await sheet.locator(".v2-mem-danger").focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction((n) => document.querySelectorAll(".v2-mem-head").length < n, before, { timeout: 3000 });
  expect(await settled(page, "v2-mem-head"), "forgetting a note moves focus to the next note");
  const next = await focused(page);
  expect(next.cls.includes("v2-mem-head") && next.text !== forgetting, "focus doesn't stay on the forgotten note");
} finally {
  await browser.close();
  server.stop(true);
}

if (fails.length) {
  console.error(`\nv2 Memory focus check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 Memory focus check passed");
