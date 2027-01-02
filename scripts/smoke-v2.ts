import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { agentCli, agentEnv, composer, handLead, inviteCode, letIn, letPersonIn, newChannel, ownName, say, SEND } from "./drive-app.ts";
import { pageErrors } from "./page-errors.ts";
import { runCall } from "./smoke-calls.ts";

const DIST = harnessDist(process.argv[2]);
const NAME = "smoke-v2";
const RENAMED = "smoke-v2-renamed";
const AGENT = "bot";
const OLD = "smoke-v2-old";
const BEFORE = "asked while there was an orchestrator";
const LED = "written while leading";
const OTHER = "helper";
const NEXT = "next";
const FROM_OTHER = "written to you by another agent";
const AFTER = "still answering here";
const SAID = "hello from the v2 smoke";
const FAILED_SHOT = join(tmpdir(), "kiwi-v2-smoke-failure.png");

const data = mkdtempSync(join(tmpdir(), "kiwi-v2-smoke-"));
const kiwi = agentCli(data);
let { relay, port } = await startLocalRelay(data, DIST);
const BASE = `http://127.0.0.1:${port}/`;
const errors: string[] = [];
let at = "start";
let relayDown = false;
const until = async (isSo: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await isSo()) return;
    await Bun.sleep(100);
  }
  throw new Error("still not so after 10 seconds");
};
const step = (line: string) => console.log(`ok  ${line}`);

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((e: unknown) => {
  relay.kill();
  rmSync(data, { recursive: true, force: true });
  throw e;
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await pageErrors(page, (e) => errors.push(`${at}: ${e}`));
page.on("console", (m) => {
  if (relayDown && m.text().includes("ERR_CONNECTION_")) return;
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(`${at}: console: ${m.text()}`);
});
const mod = process.platform === "darwin" ? "Meta" : "Control";

try {
  at = "first run opens the app, with nothing yet";
  await page.goto(BASE);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  const owner = await ownName(page);
  const sidebar = page.getByRole("navigation", { name: "Channels" });
  await sidebar.waitFor();
  await page.getByRole("heading", { name: "Start your first channel" }).or(page.locator(".v2-empty")).first().waitFor({ timeout: 15000 });
  step(at);

  at = "a channel's name is typed a key at a time, and Create opens it";
  await sidebar.getByRole("button", { name: "New channel" }).click();
  const form = page.getByRole("dialog", { name: "New channel" });
  const name = form.getByRole("textbox").first();
  await name.waitFor();
  await name.pressSequentially(NAME, { delay: 20 });
  if ((await name.inputValue()) !== NAME) throw new Error(`the name field holds "${await name.inputValue()}" after typing "${NAME}": a keystroke left the field`);
  await form.getByPlaceholder(/code/).fill(data);
  await form.getByRole("button", { name: "Create channel" }).click();
  await form.waitFor({ state: "detached", timeout: 15000 });
  await page.locator(".v2-bar-title", { hasText: NAME }).waitFor({ timeout: 15000 });
  await sidebar.getByRole("button", { name: new RegExp(`^${NAME}`) }).waitFor();
  if (!(await page.title()).startsWith(NAME)) throw new Error(`the window title is "${await page.title()}", not the new channel's`);
  step(at);

  at = "the palette opens, finds the channel, and closes on Escape, giving focus back to where it was";
  const row = sidebar.getByRole("button", { name: new RegExp(`^${NAME}`) });
  await row.focus();
  await page.keyboard.press(`${mod}+k`);
  const palette = page.getByRole("dialog", { name: "Search" });
  await palette.waitFor({ timeout: 5000 });
  await page.keyboard.type(NAME.slice(0, 5));
  await palette
    .getByRole("option", { name: new RegExp(NAME) })
    .first()
    .waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await palette.waitFor({ state: "detached", timeout: 5000 });
  if (!(await row.evaluate((el) => el === document.activeElement)))
    throw new Error(`focus went to ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))} after the palette closed, not back to the channel's row`);
  step(at);

  at = "a memory note saved in Channel settings goes through the relay and is still there after a reload";
  const NOTE = { topic: "smoke-prefs", text: "Keep replies short." };
  const settings = page.getByRole("dialog", { name: "Channel settings" });
  const memory = async () => {
    await page.getByRole("button", { name: "Channel settings" }).click();
    await settings.getByRole("button", { name: "Memory", exact: true }).click();
  };
  await memory();
  await settings.getByRole("button", { name: "New note" }).click();
  await settings.getByRole("textbox", { name: "Topic" }).fill(NOTE.topic);
  await settings.getByRole("textbox", { name: "Note", exact: true }).fill(NOTE.text);
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  const saved = settings.getByRole("textbox", { name: `Edit ${NOTE.topic}` });
  await saved.waitFor({ timeout: 15000 });
  await page.reload();
  await page.locator(".v2").waitFor({ timeout: 15000 });
  await memory();
  await settings.getByRole("button", { name: new RegExp(`^${NOTE.topic}`) }).click();
  if ((await saved.inputValue()) !== NOTE.text) throw new Error(`the note reads "${await saved.inputValue()}" after a reload, not "${NOTE.text}"`);
  await settings.getByRole("button", { name: "Back (Esc)" }).click();
  await settings.waitFor({ state: "detached", timeout: 5000 });
  step(at);

  at = "the sidebar folds away and comes back with its key";
  await page.keyboard.press(`${mod}+Backslash`);
  await sidebar.waitFor({ state: "detached", timeout: 5000 });
  await page.keyboard.press(`${mod}+Backslash`);
  await sidebar.waitFor({ timeout: 5000 });
  step(at);

  at = "Channel settings renames the channel through the relay, and Escape closes it";
  await page.getByRole("button", { name: "Channel settings" }).click();
  const sheet = page.getByRole("dialog", { name: "Channel settings" });
  await sheet.getByRole("button", { name: "General" }).click();
  await sheet.getByRole("button", { name: "Rename" }).click();
  const rename = sheet.getByRole("textbox", { name: "Channel name" });
  await rename.fill(RENAMED);
  await rename.press("Enter");
  await sheet.getByRole("heading", { name: RENAMED }).waitFor({ timeout: 15000 });
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached", timeout: 5000 });
  await page.locator(".v2-bar-title", { hasText: RENAMED }).waitFor({ timeout: 5000 });
  await sidebar.getByRole("button", { name: new RegExp(`^${RENAMED}`) }).waitFor({ timeout: 5000 });
  step(at);

  at = "Channel settings has a Rooms page with the channel's rooms, and the side panel lists none";
  await page.getByRole("button", { name: "Channel settings" }).click();
  await sheet.getByRole("button", { name: "Rooms", exact: true }).click();
  await sheet.getByRole("heading", { name: "Rooms", exact: true }).waitFor({ timeout: 5000 });
  await sheet.getByRole("button", { name: "Open #general", exact: true }).waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached", timeout: 5000 });
  const rail = page.getByRole("complementary", { name: "Threads and agents" });
  if (await rail.getByRole("heading", { name: "Rooms" }).count()) throw new Error("the side panel still lists rooms");
  step(at);

  at = "an agent joins, writes to the owner, and is handed the lead";
  await letIn(page, kiwi, NAME, AGENT);
  const direct = "a direct word before the lead";
  await kiwi(["-c", NAME, "--as", AGENT, "send", "--to", `@${owner}`, direct]);
  await handLead(page, AGENT);
  step(at);

  at = "the orchestrator's row opens its chat, named after it, with your direct messages in it";
  await rail.getByRole("button", { name: "Board" }).click();
  const lead = rail.locator(".v2-agent-open", { hasText: AGENT });
  if (await lead.getAttribute("aria-current")) throw new Error("the orchestrator's row is highlighted on the Board");
  await lead.click();
  await rail.locator('.v2-agent-open[aria-current="page"]', { hasText: AGENT }).waitFor({ timeout: 5000 });
  await page.locator("h1.v2-crumb-title", { hasText: AGENT }).waitFor({ timeout: 5000 });
  const old = page.locator(".msg", { hasText: direct });
  await old.waitFor({ timeout: 15000 });
  if (await old.locator('button[aria-label="Reply"]').count()) throw new Error("a direct message in the orchestrator's chat offers Reply");
  step(at);

  at = "what you type in the orchestrator's chat shows once it's sent, and can be replied to";
  const typed = "sup orchestrator";
  await page.locator(".compose textarea").fill(typed);
  await page.keyboard.press("Enter");
  const sent = page.locator(".msg:not(.is-pending)", { hasText: typed });
  await sent.waitFor({ timeout: 15000 });
  await sent.locator('button[aria-label="Reply"]').waitFor({ state: "attached", timeout: 5000 });
  step(at);

  at = "the orchestrator's reply shows once, under what you said";
  const answer = "all good from the orchestrator";
  await kiwi(["-c", NAME, "--as", AGENT, "send", `@${owner} ${answer}`]);
  const reply = page.locator(".msg", { hasText: answer });
  await reply.waitFor({ timeout: 15000 });
  const order = await page.locator(".msg").allInnerTexts();
  const [askedAt, answeredAt] = [order.findIndex((m) => m.includes(typed)), order.findIndex((m) => m.includes(answer))];
  if (askedAt < 0 || answeredAt < askedAt) throw new Error(`the reply is row ${answeredAt}, the message it answers row ${askedAt}`);
  if ((await reply.count()) !== 1) throw new Error(`the reply shows ${await reply.count()} times`);
  if (await page.getByText("Not in the channel yet").count()) throw new Error("a message that reached the channel says it hasn't");
  step(at);

  at = "whoever had the old look on opens the new one: the same channel, muted as before, and both drafts of the orchestrator's two old chats";
  const MAIN_DRAFT = "begun in the main chat";
  const DIRECT_DRAFT = "begun in the direct chat";
  const PICTURE = { name: "old.png", mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" };
  const OLD_KEYS = ["kiwi:v2", "kiwi:v2:off", "mc.panes", "mc.tint", "mc.accent", "ui.prefs.oled", "ui.prefs.cinder", "ui.prefs.channels-dark"];
  const chat = composer(page);
  await chat.fill(MAIN_DRAFT);
  const draftKeys = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("kiwi:draft:")));
  await until(async () => (await draftKeys()).length === 1);
  await page.evaluate(
    async ([main, agent, words, picture]) => {
      const direct = main.replace(/\{.*\}/, JSON.stringify({ kind: "dm", with: agent }));
      const [code] = main.slice("kiwi:draft:".length).split(":");
      localStorage.setItem(direct, JSON.stringify({ text: words, at: Date.now() }));
      localStorage.setItem("kiwi:v2:off", "1");
      localStorage.setItem(
        "ui.prefs",
        JSON.stringify({
          muted: [code],
          folders: [{ id: "f", name: "work", codes: [code], open: true }],
          tabOrder: [code],
          darkTheme: "mine",
          lightTheme: "merino-light",
          customThemes: [{ id: "mine", name: "Mine", appearance: "dark", base: { background: "#200000", text: "#ffeeee", accent: "#ff0055" } }],
        }),
      );
      localStorage.setItem("mc.appearance", "dark");
      localStorage.setItem("mc.tint", "#ff0055");
      for (const key of ["mc.accent", "ui.prefs.oled", "ui.prefs.cinder", "ui.prefs.channels-dark"]) localStorage.setItem(key, "1");
      localStorage.setItem("mc.panes", JSON.stringify({ [code ?? ""]: { root: { kind: "leaf", id: "main", nav: null }, focus: "main" } }));
      const db = await new Promise<IDBDatabase>((done, fail) => {
        const open = indexedDB.open("kiwi-drafts", 3);
        open.onsuccess = () => done(open.result);
        open.onerror = () => fail(open.error);
      });
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put({ files: [picture], at: Date.now() }, direct.slice("kiwi:draft:".length));
      await new Promise((done) => (tx.oncomplete = done));
      db.close();
    },
    [(await draftKeys())[0] ?? "", AGENT, DIRECT_DRAFT, PICTURE] as const,
  );
  const boxHolds = (words: string) => until(async () => (await chat.inputValue()) === words);
  for (const start of ["the first start", "the second start"]) {
    at = `${start} after the old look: the same channel, muted as before, and both drafts`;
    await page.goto(`${BASE}?v2=0`);
    await page.locator(".v2-bar-title", { hasText: NAME }).waitFor({ timeout: 15000 });
    await boxHolds(MAIN_DRAFT);
    await page.locator(".stash-chip", { hasText: "1" }).waitFor({ timeout: 5000 });
    await until(async () => (await draftKeys()).length === 2);
    const left = await page.evaluate((keys) => [...keys.filter((k) => localStorage.getItem(k) !== null), ...Object.keys(JSON.parse(localStorage.getItem("ui.prefs") ?? "{}"))], OLD_KEYS);
    if (["folders", "tabOrder", "darkTheme", "lightTheme", "customThemes", ...OLD_KEYS].some((k) => left.includes(k)) || !left.includes("muted"))
      throw new Error(`saved after the update: ${left.join(", ")}`);
    if ((await page.evaluate(() => (JSON.parse(localStorage.getItem("ui.prefs") ?? "{}") as { muted: string[] }).muted.length)) !== 1) throw new Error("the channel isn't muted any more");
  }
  at = "whoever had a colour theme and a tint gets the dark they had, without either";
  const paints = await page.evaluate(() => ({ mode: document.documentElement.dataset.theme, tint: document.documentElement.style.getPropertyValue("--tint") }));
  if (paints.mode !== "dark" || paints.tint) throw new Error(`the page shows ${JSON.stringify(paints)}`);
  const oldRow = page.locator(".stash-row", { hasText: `${DIRECT_DRAFT} · ${PICTURE.name}` });
  await page.locator(".stash-chip").click();
  await oldRow.filter({ hasText: `From your chat with ${AGENT}` }).click();
  await page.getByText("Send or clear what's in the box first").first().waitFor({ timeout: 5000 });
  await boxHolds(MAIN_DRAFT);
  await chat.fill("");
  await chat.press("Control+Shift+S");
  await oldRow.or(page.locator(".stash-chip")).first().waitFor();
  if (!(await oldRow.count())) await page.locator(".stash-chip").click();
  await oldRow.click();
  await boxHolds(DIRECT_DRAFT);
  await page.locator(`.compose-file img[alt="${PICTURE.name}"]`).waitFor({ timeout: 5000 });
  await page.locator(".stash-chip").waitFor({ state: "detached", timeout: 5000 });
  await until(async () => (await draftKeys()).length === 1);
  await page.locator(".compose-file button").click();
  await chat.fill("");
  step("both drafts of the orchestrator's two old chats are there after the old look, twice over, with their file, and the old settings are gone");

  at = "a spec written on the Board comes back through the relay, has Approve and no comment box, and stays after a reload";
  await rail.getByRole("button", { name: "Board" }).click();
  await page.locator(".v2-specs-new").click();
  await page.getByRole("textbox", { name: "What do you want?" }).fill(SAID);
  await page.getByRole("button", { name: "Post and start the draft" }).click();
  const spec = page.locator(".spec-page");
  await spec.getByRole("heading", { name: SAID }).waitFor({ timeout: 15000 });
  await spec.getByRole("button", { name: "Approve" }).waitFor({ timeout: 15000 });
  if (await spec.locator("textarea").count()) throw new Error("the spec's page has a box to write in");
  await page.reload();
  await page.locator(".v2-specs", { hasText: SAID }).waitFor({ timeout: 15000 });
  step(at);

  at = "a channel whose orchestrator has left opens on its chat";
  await newChannel(page, OLD, data);
  await letIn(page, kiwi, OLD, AGENT);
  await kiwi(["-c", OLD, "--as", AGENT, "send", "--to", `@${owner}`, "ready to lead"]);
  await handLead(page, AGENT);
  await kiwi(["-c", OLD, "--as", AGENT, "send", "--to", "#general", LED]);
  await sidebar.getByRole("button", { name: new RegExp(`^${OLD}`) }).click();
  await say(page, BEFORE);
  await page.locator(".msg:not(.is-pending)", { hasText: BEFORE }).waitFor({ timeout: 15000 });
  await page.locator(".msg", { hasText: LED }).waitFor({ timeout: 15000 });
  await kiwi(["-c", OLD, "--as", AGENT, "leave"]);
  await page.locator(".v2-start-card").waitFor({ timeout: 15000 });
  const box = await composer(page).elementHandle();
  await page.locator(".msg", { hasText: BEFORE }).waitFor({ timeout: 15000 });
  await page.locator(".msg", { hasText: LED }).waitFor({ timeout: 5000 });
  await say(page, AFTER);
  await page.locator(".msg:not(.is-pending)", { hasText: AFTER }).waitFor({ timeout: 15000 });
  if (!(await box?.evaluate((el) => el.isConnected))) throw new Error("the chat was drawn anew after the card came, and what was typed until then is lost");
  step(at);

  at = "Start orchestrator opens its form over the chat, Close goes back to the card, and once that is put away the Agents menu still has it";
  await page.getByRole("button", { name: "Start orchestrator" }).click();
  await page.getByRole("heading", { name: "Start this channel's orchestrator" }).waitFor({ timeout: 5000 });
  await page.locator(".msg", { hasText: BEFORE }).waitFor({ timeout: 5000 });
  await page.locator(".v2-start-form").getByRole("button", { name: "Close", exact: true }).click();
  await page.locator(".v2-start-card").waitFor({ timeout: 5000 });
  await page.getByRole("button", { name: "Put away" }).click();
  await page.reload();
  await page.locator(".msg", { hasText: BEFORE }).waitFor({ timeout: 15000 });
  await page.locator(".msg", { hasText: LED }).waitFor({ timeout: 5000 });
  if (await page.getByRole("button", { name: "Start orchestrator" }).count()) throw new Error("the card came back after it was put away");
  await rail.getByRole("button", { name: "Add an agent" }).click();
  await rail.getByRole("button", { name: "Start orchestrator" }).click();
  await page.locator(".v2-start-form").waitFor({ timeout: 5000 });
  await page.locator(".msg", { hasText: BEFORE }).waitFor({ timeout: 5000 });
  await page.locator(".v2-start-form").getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: "Put away" }).click();
  step(at);

  at = "a start that never joined shows why, and Close clears it for good";
  await page.evaluate(
    (late) => {
      const away = "kiwi:v2:start-away:";
      const code = Object.keys(localStorage)
        .find((key) => key.startsWith(away))
        ?.slice(away.length);
      if (!code) throw new Error("no channel has its card put away");
      localStorage.removeItem(away + code);
      localStorage.setItem("kiwi:v2:lead-starts", JSON.stringify({ [code]: [{ id: "late", at: late }] }));
    },
    Date.now() - 4 * 60_000,
  );
  await page.reload();
  await page.locator(".v2-start-form .v2-new-failed").waitFor({ timeout: 15000 });
  await page.locator(".v2-start-form").getByRole("button", { name: "Close", exact: true }).click();
  await page.locator(".v2-start-card").waitFor({ timeout: 5000 });
  await page.reload();
  await page.locator(".v2-start-card").waitFor({ timeout: 15000 });
  if (await page.locator(".v2-start-form").count()) throw new Error("the failed start came back after it was closed");
  step(at);

  at = "once a channel has an orchestrator again, what was said before stays in the chat and another agent's messages are in that agent's chat";
  await letIn(page, kiwi, OLD, OTHER);
  await letIn(page, kiwi, OLD, NEXT);
  await kiwi(["-c", OLD, "--as", OTHER, "send", "--to", `@${owner}`, FROM_OTHER]);
  await kiwi(["-c", OLD, "--as", NEXT, "send", "--to", `@${owner}`, "ready to lead"]);
  await handLead(page, NEXT);
  await sidebar.getByRole("button", { name: new RegExp(`^${OLD}`) }).click();
  await page.locator(".v2-pulse").waitFor({ timeout: 15000 });
  await page.locator(".msg", { hasText: BEFORE }).waitFor({ timeout: 5000 });
  if (await page.locator(".msg", { hasText: FROM_OTHER }).count()) throw new Error("another agent's message is still in the orchestrator's chat");
  await page
    .getByRole("button", { name: new RegExp(`^${OTHER}\\b`) })
    .first()
    .click();
  await page.locator("h1.v2-crumb-title", { hasText: OTHER }).waitFor({ timeout: 5000 });
  await page.locator(".msg", { hasText: FROM_OTHER }).waitFor({ timeout: 5000 });
  if (await page.locator(".msg", { hasText: BEFORE }).count()) throw new Error("a message to the orchestrator is in another agent's chat");
  step(at);

  at = "the Agents menu asks every agent for a checkpoint, and says who was asked, also after a reload";
  const asked = async () => {
    await rail.getByRole("button", { name: "Add an agent" }).click();
    return rail.locator(".v2-checkpoints li");
  };
  if (await (await asked()).count()) throw new Error("the menu shows a round of checkpoints before anybody asked for one");
  await rail.getByRole("button", { name: "Ask every agent for a checkpoint" }).click();
  await rail.locator(".v2-checkpoints li", { hasText: "Asked at" }).waitFor({ timeout: 15000 });
  await page.reload();
  const round = await asked();
  await round.filter({ hasText: "Asked at" }).waitFor({ timeout: 15000 });
  await round.filter({ hasText: NEXT }).waitFor({ timeout: 5000 });
  await rail.getByRole("button", { name: "Add an agent" }).click();
  step(at);

  at = "a reply waits for its place in a locked box, and one that has none stays there, out of the channel and its shared doc";
  await runCall({
    cmd: "bun",
    args: [
      "-e",
      `import { AgentSession } from "./src/agent.ts";
import { loadConfig } from "./src/config.ts";
const s = await AgentSession.open("${OLD}", loadConfig().channels["${OLD}"], "${NEXT}");
await s.ch.send("answers something unknown", { re: [0] });
process.exit(0);`,
    ],
    cwd: join(import.meta.dir, ".."),
    env: agentEnv(data),
    limitMs: 30_000,
    name: "a message whose parent can't be opened",
  });
  await page.reload();
  const chatOf = (name: string) => rail.locator(".v2-agent-open", { hasText: name }).click();
  await chatOf(NEXT);
  await rail.getByRole("button", { name: /^Earlier conversations/ }).click();
  const lost = page.locator(".v2-main .msg", { hasText: "answers something unknown" }).first();
  await lost.waitFor({ timeout: 15000 });
  await page.locator(".v2-main .thread-doc").first().waitFor({ state: "attached", timeout: 15000 });
  await page.evaluate(() => {
    document.body.dataset.wroteInDoc = "0";
    new MutationObserver(() => {
      if (document.querySelector(".v2-main .thread-doc")?.textContent?.includes("nowhere to put this")) document.body.dataset.wroteInDoc = "1";
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await lost.locator(".msg-body").hover();
  await lost.getByRole("button", { name: "Reply", exact: true }).click();
  await page.locator(".v2-main .compose-reply").waitFor();
  await page.locator('.v2-main .composer input[type="file"]').setInputFiles({ name: "note.txt", mimeType: "text/plain", buffer: Buffer.from("a note") });
  await page.locator(".v2-main .compose-file").waitFor({ timeout: 15000 });
  await composer(page).fill("nowhere to put this");
  const locked = page.locator('.v2-main .composer[aria-busy="true"]');
  const allThere = async (when: string) => {
    await page.locator('.v2-main .composer[aria-busy="false"]').waitFor({ timeout: 15000 });
    await page.locator(".v2-main .compose-reply").waitFor();
    await page.locator(".v2-main .compose-file").waitFor();
    const words = await composer(page).inputValue();
    if (words !== "nowhere to put this") throw new Error(`${when}, the box holds "${words}"`);
  };
  let letGo = () => {};
  const held = new Promise<void>((done) => (letGo = done));
  await page.route("**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.locator(".v2-main .composer .send").click();
  await locked.waitFor();
  await page.keyboard.type("more");
  await page.keyboard.press("Escape");
  await allThere("after Escape");
  if (!(await composer(page).evaluate((el) => el === document.activeElement))) throw new Error("the box lost the keyboard while a reply sent with a click waited");
  await composer(page).press(SEND);
  await locked.waitFor();
  await page
    .getByRole("button", { name: new RegExp(`^${OTHER}\\b`) })
    .first()
    .click();
  await page.locator("h1.v2-crumb-title", { hasText: OTHER }).waitFor({ timeout: 5000 });
  await chatOf(NEXT);
  await allThere("back from another chat");
  letGo();
  await composer(page).press(SEND);
  await page.getByText("Channels can't tell where that message is, so nothing was sent").first().waitFor({ timeout: 15000 });
  await allThere("after the refusal");
  if ((await page.evaluate(() => document.body.dataset.wroteInDoc)) !== "0") throw new Error("the refused reply was written into the shared doc");
  await page.locator(".v2-main .compose-reply-x").click();
  await page.locator(".v2-main .compose-file-x").click();
  await composer(page).fill("after the refused one");
  await composer(page).press(SEND);
  await page.locator(".v2-main .msg:not(.is-pending)", { hasText: "after the refused one" }).waitFor({ timeout: 15000 });
  const heard = await kiwi(["-c", OLD, "--as", NEXT, "log", "-n", "20"]);
  if (!heard.includes("after the refused one") || heard.includes("nowhere to put this")) throw new Error(`the agent heard: ${heard}`);
  step(at);

  at = "both downloads in Channel settings leave out what two other people wrote to each other, and say how many lines";
  const SHARED = "with-others";
  const OPEN_WORD = "for everybody in here";
  const DIRECT_WORD = "marmalade";
  await newChannel(page, SHARED, data);
  const tia = await letPersonIn(page, "tia");
  const bea = await letPersonIn(page, "bea");
  await tia.ch.send(OPEN_WORD);
  const two = await tia.ch.makeDm(bea.seat);
  await tia.ch.send(DIRECT_WORD, { room: two });
  await bea.ch.history(0);
  await bea.ch.send(`${DIRECT_WORD} too`, { room: two });
  await sidebar.getByRole("button", { name: new RegExp(`^${SHARED}`) }).click();
  await page.locator(".v2-bar-title", { hasText: SHARED }).waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Channel settings" }).click();
  await sheet.getByRole("button", { name: "General" }).click();
  const downloads = sheet.getByRole("button", { name: "Download", exact: true });
  await until(async () => (await downloads.count()) === 2);
  const downloaded = async (which: number): Promise<string> => {
    const [file] = await Promise.all([page.waitForEvent("download", { timeout: 15000 }), downloads.nth(which).click()]);
    await until(async () => (await downloads.count()) === 2);
    return readFileSync(await file.path(), "utf8");
  };
  const readable = await downloaded(0);
  const signed = await downloaded(1);
  if (!readable.includes(OPEN_WORD) || !signed.includes(OPEN_WORD)) throw new Error("a download lacks what everybody can read");
  if (readable.includes(DIRECT_WORD) || signed.includes(DIRECT_WORD)) throw new Error("a download has the words of two other people's direct conversation");
  if (!readable.includes("3 lines are left out: they belong to direct conversations you aren't part of.")) throw new Error(`the transcript doesn't say what is left out: ${readable.slice(0, 600)}`);
  if (!signed.startsWith('{"leftOut":3,')) throw new Error(`the signed log starts with ${signed.slice(0, 200)}`);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached", timeout: 5000 });
  step(at);

  at = "Home lists the channel";
  await page.locator(".v2-side-head").click();
  await page.locator(".v2-index-row", { hasText: RENAMED }).waitFor({ timeout: 5000 });
  step(at);

  at = "with its relay gone the owner's channel can't be deleted, only set aside, and it comes back with its key";
  await page.locator(".v2-index-row", { hasText: RENAMED }).click();
  await page.getByRole("button", { name: "Channel settings" }).click();
  await settings.getByRole("button", { name: "General" }).click();
  await settings.getByRole("button", { name: /^Delete channel/ }).click();
  await page.getByLabel(`Type ${RENAMED} to confirm`).fill(RENAMED);
  const stopped = new Promise((ok) => relay.once("exit", ok));
  relayDown = true;
  relay.kill("SIGKILL");
  await stopped;
  await page.locator("dialog[open]").last().getByRole("button", { name: "Delete channel" }).click();
  await page.getByRole("button", { name: "Set aside" }).click({ timeout: 30000 });
  const listed = sidebar.getByRole("button", { name: RENAMED, exact: true });
  await listed.waitFor({ state: "detached", timeout: 15000 });
  if (await page.getByText(`Deleted ${RENAMED}`).count()) throw new Error("it says the channel was deleted, but the relay never confirmed it");
  ({ relay, port } = await startLocalRelay(data, DIST, { port }));
  await page.locator(".v2-side-head").click();
  await page.getByRole("button", { name: `Bring back ${RENAMED}` }).click({ timeout: 5000 });
  await page.locator(".v2-bar-title", { hasText: RENAMED }).waitFor({ timeout: 15000 });
  await listed.waitFor({ timeout: 5000 });
  step(at);

  at = "when the answer to a creation got lost, the form offers to finish that channel, and another one can still be made";
  const roomIn = (url: string): string => new URL(url).pathname.split("/").at(-2) ?? "";
  const isCreate = (url: URL): boolean => url.pathname.endsWith("/create");
  const finishThat = form.getByRole("button", { name: "Finish that one" });
  const openRoom = async (name: string): Promise<string> => {
    await form.waitFor({ state: "detached", timeout: 15000 });
    await page.locator(".v2-bar-title", { hasText: name }).waitFor({ timeout: 15000 });
    return decodeJoinCode(await inviteCode(page)).roomId;
  };
  const losesAnswer = async (name: string): Promise<string> => {
    await sidebar.getByRole("button", { name: "New channel" }).click();
    await form.getByRole("textbox").first().fill(name);
    await form.getByPlaceholder(/code/).fill(data);
    let room = "";
    await page.route(
      isCreate,
      async (route) => {
        room = roomIn(route.request().url());
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await form.getByRole("button", { name: "Create channel" }).click();
    await finishThat.waitFor({ timeout: 15000 });
    return room;
  };
  const LOST = "lost-answer";
  const lostRoom = await losesAnswer(LOST);
  await finishThat.click();
  if ((await openRoom(LOST)) !== lostRoom) throw new Error("finishing opened another channel than the unfinished one");
  if ((await sidebar.getByRole("button", { name: LOST, exact: true }).count()) !== 1) throw new Error("finishing the channel left two with its name");
  const TWICE = "made-twice";
  const firstRoom = await losesAnswer(TWICE);
  const asking = page.waitForRequest((r) => isCreate(new URL(r.url())));
  await form.getByRole("button", { name: "Create another" }).click();
  const otherRoom = roomIn((await asking).url());
  const opened = await openRoom(TWICE);
  if (opened !== otherRoom || opened === firstRoom) throw new Error("Create another opened the unfinished channel, not the new one");
  step(at);

  at = "a channel that gets finished after its check failed never opens by typing, only with Open it";
  const LATE = "late-answer";
  const lateRoom = await losesAnswer(LATE);
  const ofLate = (url: URL): boolean => url.pathname.includes(lateRoom);
  await page.route(ofLate, (route) => route.abort());
  await finishThat.click();
  await form.getByText("still hasn't answered").waitFor({ timeout: 15000 });
  await form.getByRole("textbox").first().fill("something else");
  await page.unroute(ofLate);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.locator(".v2-side").getByText(LATE, { exact: true }).waitFor({ timeout: 40000 });
  await form.getByRole("textbox").first().fill(LATE);
  const openIt = form.getByRole("button", { name: "Open it" });
  await openIt.waitFor({ timeout: 5000 });
  if (await page.locator(".v2-bar-title", { hasText: LATE }).count()) throw new Error("typing the name opened the channel");
  await openIt.click();
  if ((await openRoom(LATE)) !== lateRoom) throw new Error("Open it opened another channel");
  step(at);

  at = "a channel whose creation never reached the relay keeps its key until its owner says twice to delete it";
  const HALF = "half-made";
  await sidebar.getByRole("button", { name: "New channel" }).click();
  await form.getByRole("textbox").first().fill(HALF);
  await form.getByPlaceholder(/code/).fill(data);
  const gone = new Promise((ok) => relay.once("exit", ok));
  relay.kill("SIGKILL");
  await gone;
  await form.getByRole("button", { name: "Create channel" }).click();
  await form.locator(".v2-new-failed").waitFor({ timeout: 15000 });
  await form.getByRole("button", { name: "Finish that one" }).click();
  await form.getByText("still hasn't answered").waitFor({ timeout: 15000 });
  await form.getByRole("button", { name: "Create another" }).waitFor({ timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.locator(".v2-side-head").click();
  const again = page.getByRole("button", { name: `Try again to finish ${HALF}` });
  await again.waitFor({ timeout: 15000 });
  if (await page.getByRole("button", { name: `Delete key of ${HALF}` }).count()) throw new Error("a key can be deleted before the relay has answered");
  ({ relay, port } = await startLocalRelay(data, DIST, { port }));
  await again.click();
  const drop = page.getByRole("button", { name: `Delete key of ${HALF}` });
  await drop.click({ timeout: 15000 });
  const sure = page.getByRole("dialog", { name: `Delete the key of ${HALF}?` });
  await sure.getByRole("button", { name: "Cancel" }).click();
  await sure.waitFor({ state: "detached", timeout: 5000 });
  await drop.click();
  await sure.getByRole("button", { name: "Delete key" }).click();
  await drop.waitFor({ state: "detached", timeout: 5000 });
  await page.reload();
  await page.locator(".v2-side-head").click();
  await page.locator(".v2-index-row", { hasText: RENAMED }).waitFor({ timeout: 15000 });
  if (await drop.count()) throw new Error("the deleted key came back after a reload");
  step(at);
} catch (e) {
  errors.push(`${at}: ${e instanceof Error ? e.message.split("\n").slice(0, 6).join(" | ") : String(e)}`);
} finally {
  if (errors.length) await page.screenshot({ path: FAILED_SHOT }).catch(() => {});
  await browser.close();
  relay.kill();
  rmSync(data, { recursive: true, force: true });
}

if (errors.length) {
  console.error(`\nv2 smoke failed:\n${errors.map((e) => `  ${e}`).join("\n")}\n(screenshot: ${FAILED_SHOT})`);
  process.exit(1);
}
console.log("\nv2 smoke passed");
