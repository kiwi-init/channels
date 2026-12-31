import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  const area = page.getByRole("textbox", { name: "Message" });
  const chip = page.locator(".stash-chip");
  const rows = page.locator(".stash-row");
  await area.click();
  for (const text of ["first draft", "second draft"]) {
    await area.fill(text);
    await area.press("Control+s");
  }
  await chip.waitFor();
  expect((await area.inputValue()) === "", "Ctrl+S stashes the draft and empties the composer");

  await chip.click();
  await rows.first().waitFor();
  expect((await rows.count()) === 2, "the chip opens the list with both drafts");
  await rows.nth(1).click();
  await page.waitForTimeout(100);
  expect((await area.inputValue()) === "first draft", "clicking an older row puts it back in the composer");
  expect((await page.locator(".stash-list").count()) === 0, "the list closes after a row is taken");

  await area.fill("");
  await chip.click();
  await rows.first().waitFor();
  await chip.click();
  await page.waitForTimeout(100);
  expect((await page.locator(".stash-list").count()) === 0, "clicking the chip again closes the list");

  await chip.click();
  await rows.first().click();
  await page.waitForTimeout(100);
  expect((await area.inputValue()) === "second draft", "clicking the last row brings it back");
  expect((await chip.count()) === 0, "the chip goes once the stash is empty");

  await area.press("Control+s");
  await chip.waitFor();
  await page.locator('.v2-main .composer input[type="file"]').setInputFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") });
  const file = page.locator(".v2-main .compose-file");
  await file.waitFor();
  await area.press("Control+Shift+S");
  await page.waitForTimeout(300);
  expect((await area.inputValue()) === "" && (await file.count()) === 1 && (await chip.count()) === 1, "with a file in the box the draft stays in the stash");
  expect((await page.getByText("Send or clear what's in the box first").count()) > 0, "and the app says why");
  await file.getByRole("button").click();
  await area.press("Control+Shift+S");
  await page.waitForTimeout(300);
  expect((await area.inputValue()) === "second draft", "with the file gone it comes back");
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
