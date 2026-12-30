import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "chromium";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

const QUIET = "Quiet time, in minutes";
const LANDING = "Tasks land on";

const tab = (page: Page, name: string) => page.getByRole("dialog", { name: "Channel settings" }).getByRole("button", { name, exact: true }).click();

const quiet = (page: Page) => page.locator(".v2-quiet-now");

async function readBack(page: Page): Promise<{ quiet: string; landing: string }> {
  await tab(page, "General");
  await quiet(page).waitFor({ state: "detached" });
  await tab(page, "Tasks");
  return { quiet: await quiet(page).innerText(), landing: await page.getByRole("combobox", { name: LANDING }).inputValue() };
}

async function change(page: Page, time: string, landing: string, where: string): Promise<void> {
  await tab(page, "Tasks");
  const slider = page.getByRole("slider", { name: QUIET });
  await slider.press("Home");
  for (let i = 0; i < 12 && (await quiet(page).innerText()) !== time; i++) await slider.press("ArrowRight");
  await page.getByRole("combobox", { name: LANDING }).selectOption(landing);
  await page.locator(".held-strip").waitFor({ timeout: 5_000 });
  await page.locator(".held-strip").waitFor({ state: "detached", timeout: 15_000 });
  const back = await readBack(page);
  expect(back.quiet === time, `${where}: quiet time saved as ${time} reads back as ${back.quiet}`);
  expect(back.landing === landing, `${where}: tasks land on "${landing || "Approval"}" reads back as "${back.landing || "Approval"}"`);
}

async function channel(shot: string, connected: boolean): Promise<void> {
  const where = connected ? "with a repo" : "without a repo";
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
  await page.getByRole("dialog", { name: "Channel settings" }).waitFor();
  await tab(page, "GitHub");
  await page.getByLabel("Add a repo", { exact: true }).waitFor();
  const repos = (await page.getByRole("dialog", { name: "Channel settings" }).locator(".ctl-label").allTextContents()).filter((label) => /^[\w.-]+\/[\w.-]+$/.test(label.trim()));
  expect(repos.length > 0 === connected, `${where}: the channel has ${repos.length} connected repos`);
  expect(
    (await quiet(page).count()) === 0 &&
      (await page
        .getByRole("dialog", { name: "Channel settings" })
        .getByText(/^Quiet time/)
        .count()) === 0,
    `${where}: the GitHub tab no longer shows quiet time`,
  );
  expect((await page.getByRole("combobox", { name: LANDING }).count()) === 0, `${where}: the GitHub tab no longer shows tasks land on`);
  await change(page, "45 min", "merge", where);
  await change(page, "1 h", "release:tag", where);
  await change(page, "20 min", "", where);
  await page.close();
}

try {
  await channel("channel-settings", true);
  await channel("channel-settings-no-repo", false);
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
