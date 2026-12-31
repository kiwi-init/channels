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
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await page.getByRole("button", { name: /^Earlier conversations/ }).click();
  const listed = page.locator(".v2-rail .v2-rail-row", { hasText: "#launch-plan" });
  await listed.waitFor();
  expect((await listed.count()) === 1, "#launch-plan starts unmuted, and its news lists it in the side panel");
  await page.getByRole("button", { name: "Channel settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Channel settings" });
  await sheet.getByRole("button", { name: "Rooms", exact: true }).click();
  const card = sheet.locator(".v2-sched-card", { has: page.getByRole("button", { name: "Open #launch-plan" }) });
  const mark = card.getByRole("img", { name: "Muted" });
  expect((await mark.count()) === 0, "its card on the Rooms page has no muted mark");
  await card.getByRole("button", { name: "Mute #launch-plan", exact: true }).click();
  await mark.waitFor();
  await listed.waitFor({ state: "detached" });
  expect((await listed.count()) === 0, "muting it on the Rooms page marks the card and takes its news out of the side panel");
  await card.getByRole("button", { name: "Unmute #launch-plan" }).click();
  await mark.waitFor({ state: "detached" });
  await card.getByRole("button", { name: "Mute #launch-plan", exact: true }).waitFor();
  await listed.waitFor();
  expect((await listed.count()) === 1, "and unmuting brings both back");
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
