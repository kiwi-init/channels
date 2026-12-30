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
const shot = flag("--shot");

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  const people = page.locator(".v2-rail-section", { has: page.getByRole("heading", { name: "People" }) });
  const rows = people.locator(".v2-rail-row");
  await rows.first().waitFor();
  const names = await rows.locator(".v2-rail-name").allInnerTexts();
  const first = rows.first();
  const mark = await first.locator(".sr").allInnerTexts();
  expect(mark[0] === "you", `your row comes first in People, marked "you" (${names.join(", ")})`);
  expect(names.length > 1, "the other people are still listed after you");
  if (shot) await page.locator(".v2-rail").screenshot({ path: shot });
  await first.click();
  const profile = page.getByRole("dialog", { name: `Profile of ${names[0]}` });
  await profile.waitFor({ timeout: 3000 }).catch(() => {});
  expect(await profile.isVisible(), "clicking your row opens your own profile");
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  const earlier = people.getByRole("button", { name: /^Earlier/ });
  await earlier.click();
  const rooms = people.locator(".v2-rail-row", { hasText: /^#/ });
  await rooms.first().waitFor();
  const roomName = (await rooms.first().locator(".v2-rail-name").innerText()).trim();
  await rooms.first().click();
  await page
    .locator(".v2-bar .v2-crumb-title", { hasText: roomName.slice(1) })
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  const title = await page.locator(".v2-bar .v2-crumb-title").innerText();
  expect(title.includes(roomName.slice(1)) && (await page.locator(".v2-main article.msg").count()) > 0, `a room with news opens from Earlier, under People (${roomName}: ${title})`);
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
