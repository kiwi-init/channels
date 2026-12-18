import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Checks v2's window keys on a Mac and on Linux or Windows: the palette key (⌘K on a Mac, Ctrl+K elsewhere) opens and
closes the palette and the sidebar key (⌘\\, Ctrl+\\) folds and unfolds the sidebar, while the other platform's modifier does
neither, so Ctrl+K stays the Mac's kill-to-end-of-line in the composer. Runs a demo shot (?shot=channel&v2=1) in
Chromium with navigator.platform set to each, no relay.

  bun scripts/ui-v2-keys.ts [--dist ui/dist]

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
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

async function keys(platform: "MacIntel" | "Linux x86_64"): Promise<void> {
  const mac = platform === "MacIntel";
  const on = mac ? "a Mac" : "Linux";
  const mine = mac ? "Meta" : "Control";
  const other = mac ? "Control" : "Meta";
  const page: Page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript((p) => Object.defineProperty(navigator, "platform", { get: () => p }), platform);
  await pageErrors(page, (e) => fails.push(`page threw on ${on}: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await page.locator(".v2-side").waitFor({ timeout: 15000 });
  const settle = () => page.waitForTimeout(300);
  const palette = page.getByRole("dialog", { name: "Search" });
  const side = page.getByRole("navigation", { name: "Channels" });

  await page.keyboard.press(`${other}+k`);
  await settle();
  expect(!(await palette.isVisible()), `on ${on}, ${other}+K does not open the palette`);
  await page.keyboard.press(`${mine}+k`);
  await palette.waitFor({ timeout: 5000 }).catch(() => {});
  expect(await palette.isVisible(), `on ${on}, ${mine}+K opens the palette`);
  await page.keyboard.press(`${mine}+k`);
  await settle();
  expect(!(await palette.isVisible()), `on ${on}, ${mine}+K closes it again`);

  if (await palette.isVisible()) await page.keyboard.press("Escape");
  const composer = page.locator(".v2 .compose textarea").first();
  await composer.click();
  await composer.fill("keep this line");
  await page.keyboard.press(`${other}+k`);
  await settle();
  expect(!(await palette.isVisible()), `on ${on}, ${other}+K in the composer leaves the palette shut`);
  await composer.fill("");

  const shown = await side.isVisible();
  await page.keyboard.press(`${other}+Backslash`);
  await settle();
  expect((await side.isVisible()) === shown, `on ${on}, ${other}+\\ leaves the sidebar as it is`);
  await page.keyboard.press(`${mine}+Backslash`);
  await settle();
  expect((await side.isVisible()) !== shown, `on ${on}, ${mine}+\\ ${shown ? "folds" : "unfolds"} the sidebar`);
  await page.keyboard.press(`${mine}+Backslash`);
  await settle();
  expect((await side.isVisible()) === shown, `on ${on}, ${mine}+\\ again puts the sidebar back`);
  await page.close();
}

try {
  await keys("MacIntel");
  await keys("Linux x86_64");
} finally {
  await browser.close();
  void server.stop(true);
}
if (fails.length) {
  console.error(`\nv2 keys: ${fails.length} failed`);
  process.exit(1);
}
console.log("\nv2 keys: ok");
