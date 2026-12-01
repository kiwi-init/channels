import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "chromium";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=back-picker`);
  const modal = page.getByRole("dialog", { name: "Bring agents back" });
  const seats = modal.locator("label.back-seat");
  await seats.first().waitFor();
  const names = await modal.locator(".back-seat-name").allInnerTexts();
  expect(!names.some((n) => /moss|fern/.test(n)), "members who left or were removed aren't listed");
  expect((await seats.count()) === 3, "the three agents that can start are listed, each with a checkbox");
  expect((await seats.filter({ hasText: "builder" }).filter({ hasText: "@atlas" }).count()) === 1, "a row shows the nickname with the handle");

  const fold = modal.locator("details.back-still");
  const still = fold.locator(".back-seat.is-still");
  expect((await fold.count()) === 1, "the agents that can't start are under one fold");
  expect(!(await still.first().isVisible()), "the fold starts closed");
  expect((await fold.locator("summary").innerText()).includes("(3)"), "the fold's line counts the agents under it");
  await fold.locator("summary").click();
  await still.first().waitFor({ state: "visible" });
  const sage = still.filter({ hasText: "@sage" });
  expect((await sage.count()) === 1 && (await sage.innerText()).includes("doesn't restore codex seats yet"), "an agent that can't start says why on its own row");
  expect((await sage.locator(".back-seat-channel").innerText()) === "kiwi", "a row that can't start names its channel");
  expect((await still.filter({ hasText: "Already running" }).count()) === 1, "a running agent says so on its row");
  expect((await fold.locator("[title]").count()) === 0, "no reason hides in a tooltip");

  await seats.filter({ hasText: "@win" }).locator("input").uncheck();
  const start = modal.getByRole("button", { name: "Start 2 in tmux" });
  expect((await start.count()) === 1, "unchecking an agent leaves two to start");
  await page.evaluate(() => sessionStorage.clear());
  await start.click();
  await modal.waitFor({ state: "detached" });
  const sent = await page.evaluate((key) => sessionStorage.getItem(key), "kiwi.demo.back.picks");
  expect(
    sent ===
      JSON.stringify([
        { channel: "kiwi", handle: "atlas" },
        { channel: "site", handle: "scout" },
      ]),
    `Start hands the bridge exactly the checked agents (got ${sent})`,
  );
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} failed`);
  process.exit(1);
}
