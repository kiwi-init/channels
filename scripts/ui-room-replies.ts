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

const ROOT = 112;
const OTHER_ROOT = 127;
const SIDE_REPLY = 113;
const LATER_REPLY = 114;
const NESTED_REPLY = 129;
const AFTER_NESTED = 130;

const server = serveDist(dist);
const browser = await engine.launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

async function flatChat() {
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
  expect(
    (await page.locator(".v2-main").getByRole("button", { name: "Reply in thread" }).count()) === 0 && (await feed.locator(".msg-thread").count()) === 0,
    "in the chat with the orchestrator, no message opens a thread at the side",
  );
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
}

async function ownReplies() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=room-threads&v2=1`);
  const main = page.locator(".v2-main");
  const panel = page.locator(".v2-rail-panel .panel");
  const title = page.locator("h1");
  const row = (seq: number) => main.locator(`.feed [data-seq="${seq}"]`);
  const bar = async (at: typeof main): Promise<string> => (await at.locator(".compose-reply-text").allTextContents()).join("|");
  const reply = async (at: typeof main) => {
    await at.locator(".msg-body").hover();
    await at.getByRole("button", { name: "Reply", exact: true }).click();
  };
  const agent = async () => {
    await page.locator(".v2-agent-open", { hasText: "atlas" }).click();
    await title.filter({ hasText: "atlas" }).waitFor();
  };
  const room = async () => {
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await title.filter({ hasText: "design" }).waitFor();
  };

  await reply(row(LATER_REPLY));
  const inRoom = await bar(main);
  await main.locator(".composer textarea").fill("typed in the room");
  await agent();
  expect((await bar(main)) === "", "a reply chosen in a room does not show in the chat with an agent");
  await reply(main.locator(".feed [data-seq]", { has: page.locator(".msg-body") }).last());
  const withAgent = await bar(main);
  await room();
  expect(inRoom !== "" && (await bar(main)) === inRoom && (await main.locator(".composer textarea").inputValue()) === "typed in the room", "back in the room, its own reply and text are there");
  await agent();
  expect(withAgent !== "" && withAgent !== inRoom && (await bar(main)) === withAgent, "and the chat with the agent kept its own");
  await main.locator(".compose-reply-x").click();
  expect((await bar(main)) === "", "a reply can be taken away");
  await room();
  expect((await bar(main)) === inRoom, "which leaves the one in the room alone");

  const thread = async (seq: number) => {
    await row(seq).locator(".msg-thread").click();
    await panel.locator(`[data-seq="${seq}"]`).waitFor();
  };
  const close = async () => {
    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "detached" });
  };
  await thread(ROOT);
  await reply(panel.locator(`[data-seq="${ROOT}"]`));
  const inThread = await bar(panel);
  await close();
  await thread(OTHER_ROOT);
  expect((await bar(panel)) === "", "a reply chosen in one thread does not show in another");
  await reply(panel.locator(`[data-seq="${OTHER_ROOT}"]`));
  await close();
  await thread(ROOT);
  expect(inThread !== "" && (await bar(panel)) === inThread && (await bar(main)) === inRoom, "each thread keeps its own, apart from the room's");

  await close();
  const mine = main.locator(".feed .msg", { hasText: "soon deleted" }).first();
  await main.locator(".compose-reply-x").click();
  await main.locator(".composer textarea").fill("soon deleted");
  await main.locator(".composer .send").click();
  await reply(mine);
  const whole = await bar(main);
  await mine.locator(".msg-text").first().click({ button: "right" });
  await page.getByRole("menu").getByRole("menuitem", { name: "Delete", exact: true }).click();
  await main.locator(".compose-reply-text", { hasText: "Message deleted" }).waitFor({ timeout: 15000 });
  expect(whole.includes("soon deleted") && !(await bar(main)).includes("soon deleted"), "a chosen message that is deleted meanwhile shows as deleted, not with its old words");
  await page.close();
}

async function asksForChanges() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=spec-draft&v2=1`);
  const bar = page.locator(".v2-main .compose-reply-text");
  const ask = () => page.getByRole("button", { name: "Ask for changes", exact: true }).click();
  await ask();
  await bar.waitFor();
  const asked = await bar.innerText();
  const other = page.locator(".v2-main .feed [data-seq]", { has: page.locator(".msg-body") }).first();
  await other.locator(".msg-body").hover();
  await other.getByRole("button", { name: "Reply", exact: true }).click();
  const chosen = await bar.innerText();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await ask();
  await bar.waitFor();
  expect(chosen !== asked && (await bar.innerText()) === asked, "Ask for changes answers the spec's own request, not the message chosen before");
  await page.close();
}

async function roomThreads() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=room-threads&v2=1`);
  const feed = page.locator(".feed").first();
  const row = (seq: number) => feed.locator(`[data-seq="${seq}"]`);
  const root = row(ROOT);
  await root.waitFor();
  await page.waitForTimeout(500);

  const panel = page.locator(".v2-rail-panel .panel");
  const inPanel = async (): Promise<number[]> => panel.locator("[data-seq]").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-seq"))));
  const closePanel = async () => {
    await panel.getByRole("button", { name: "Close" }).click();
    await panel.waitFor({ state: "detached" });
  };
  expect(/^\d+ repl/.test((await root.locator(".msg-thread-n").textContent()) ?? ""), 'in a room, a message with replies shows an "N replies" line');
  await root.locator(".msg-thread").click();
  await panel.locator(`[data-seq="${SIDE_REPLY}"]`).waitFor();
  const shown = await inPanel();
  expect(shown[0] === ROOT && shown.includes(SIDE_REPLY) && shown.includes(LATER_REPLY), `"N replies" opens the thread: the message, then its replies (${shown.join(", ")})`);
  await closePanel();
  await root.locator(".msg-body").hover();
  expect((await root.getByRole("button", { name: "Reply in thread" }).count()) === 1, 'a hovered message has a "Reply in thread" button');
  expect((await root.getByRole("button", { name: "Reply", exact: true }).count()) === 1, "and a Reply button that quotes it");
  await row(LATER_REPLY).locator(".msg-body").hover();
  await row(LATER_REPLY).getByRole("button", { name: "Reply in thread" }).click();
  await panel.locator(`[data-seq="${ROOT}"]`).waitFor();
  expect((await inPanel())[0] === ROOT, "on a reply, Reply in thread opens the thread of the message it answers");
  expect((await panel.getByRole("button", { name: "Reply in thread" }).count()) === 0 && (await panel.locator(".msg-thread").count()) === 0, "inside the thread, no row offers a thread of its own");
  await closePanel();

  expect((await row(SIDE_REPLY).count()) === 1, "a reply the CLI marks thread-only still shows in the room");
  expect((await row(SIDE_REPLY).locator(".msg-quote").count()) === 0, "right under the message it answers, a reply needs no quote");
  const quoted = async (seq: number): Promise<string> => (await row(seq).locator(".msg-quote-text").allTextContents()).join(" ");
  const rootText = (await root.locator(".msg-text").first().textContent()) ?? "";
  const later = (await quoted(LATER_REPLY)).replace(/…$/, "").slice(0, 20);
  expect(later.length > 0 && rootText.includes(later), "a reply further down quotes the message it answers");
  expect((await row(NESTED_REPLY).count()) === 1, "a reply to a reply shows inline too");
  expect((await quoted(AFTER_NESTED)).startsWith("Where the first load stands"), "a reply after a reply to a reply quotes its own message");

  await row(LATER_REPLY).locator(".msg-text").first().click({ button: "right" });
  const menu = page.getByRole("menu");
  await menu.waitFor();
  expect((await menu.getByRole("menuitem", { name: "Reply", exact: true }).count()) === 1, "the message menu has Reply");
  await menu.getByRole("menuitem", { name: "Reply in thread" }).click();
  await panel.locator(`[data-seq="${ROOT}"]`).waitFor();
  expect((await inPanel())[0] === ROOT, 'and "Reply in thread", which opens the same thread');
  await page.close();
}

try {
  await flatChat();
  await roomThreads();
  await ownReplies();
  await asksForChanges();
} finally {
  await browser.close();
  server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} failed`);
  process.exit(1);
}
