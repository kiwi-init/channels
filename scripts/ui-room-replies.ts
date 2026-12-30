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
const engine = process.argv.includes("--webkit") ? webkit : chromium;

const ELSEWHERE = 112;
const FAR_REPLY = 113;
const ANSWERED = 128;
const NEXT_REPLY = 129;

const server = serveDist(dist);
const browser = await engine.launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  const feed = page.locator(".feed").first();
  const row = (seq: number) => feed.locator(`[data-seq="${seq}"]`);
  await row(FAR_REPLY).waitFor();
  await page.waitForTimeout(500);

  expect((await row(ELSEWHERE).count()) === 0, "a message from a task's thread is not in the chat with the orchestrator");
  const quoted = (seq: number) => row(seq).locator(".msg-quote-text").allTextContents();
  expect((await quoted(FAR_REPLY)).join(" ").startsWith("Bundle is down 38 KB so far"), "a reply to it shows in the chat and quotes it");
  expect((await row(NEXT_REPLY).count()) === 1 && (await row(NEXT_REPLY).locator(".msg-quote").count()) === 0, "right under the message it answers, a reply needs no quote");

  await row(ANSWERED).locator(".msg-body").hover();
  expect((await row(ANSWERED).getByRole("button", { name: "Reply", exact: true }).count()) === 1, "a hovered message has a Reply button");
  expect((await page.locator(".v2-main").getByRole("button", { name: "Reply in thread" }).count()) === 0 && (await feed.locator(".msg-thread").count()) === 0, "no message opens a thread at the side");
  await row(ANSWERED).getByRole("button", { name: "Reply", exact: true }).click();
  const quoting = page.locator(".v2-main .compose-reply");
  await quoting.waitFor();
  expect((await quoting.innerText()).includes("can we skip step 3 for now?"), "Reply quotes the message in the writing box");
  await page.keyboard.press("Escape");
  await quoting.waitFor({ state: "detached" });

  await row(ANSWERED).locator(".msg-text").first().click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor();
  expect(
    (await menu.getByRole("menuitem", { name: "Reply", exact: true }).count()) === 1 && (await menu.getByRole("menuitem", { name: "Reply in thread" }).count()) === 0,
    "the message menu has Reply, and no thread either",
  );
  await page.keyboard.press("Escape");
  await page.close();
} finally {
  await browser.close();
  server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} failed`);
  process.exit(1);
}
