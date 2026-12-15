import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startLocalRelay } from "./local-relay.ts";
import { harnessDist } from "./ui-harness.ts";
import { ownName } from "./perf-ui.ts";
import { pageErrors } from "./page-errors.ts";

const DIST = harnessDist(process.argv[2]);
const NAME = "smoke-v2";
const RENAMED = "smoke-v2-renamed";
const ROOM = "smoke-room";
const SAID = "hello from the v2 smoke";
const FAILED_SHOT = join(tmpdir(), "kiwi-v2-smoke-failure.png");

const data = mkdtempSync(join(tmpdir(), "kiwi-v2-smoke-"));
const { relay, port } = await startLocalRelay(data, DIST);
const BASE = `http://127.0.0.1:${port}/`;
const errors: string[] = [];
let at = "start";
const step = (line: string) => console.log(`ok  ${line}`);

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }).catch((e: unknown) => {
  relay.kill();
  rmSync(data, { recursive: true, force: true });
  throw e;
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await pageErrors(page, (e) => errors.push(`${at}: ${e}`));
page.on("console", (m) => {
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(`${at}: console: ${m.text()}`);
});
const mod = process.platform === "darwin" ? "Meta" : "Control";

try {
  at = "first run opens the v2 look, with nothing yet";
  await page.goto(`${BASE}?v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  await ownName(page);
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
  await settings.getByRole("button", { name: "Save" }).click();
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

  at = "a room made in Channel settings takes a message, which comes back through the relay and stays after a reload";
  await page.getByRole("button", { name: "Channel settings" }).click();
  await sheet.getByRole("button", { name: "Rooms" }).click();
  await sheet.getByRole("button", { name: "New room" }).click();
  await sheet.getByRole("textbox", { name: "Room name" }).fill(ROOM);
  await sheet.getByRole("button", { name: "Create room" }).click();
  await sheet.getByRole("button", { name: "Create room" }).waitFor({ state: "detached", timeout: 15000 });
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached", timeout: 5000 });
  const rail = page.getByRole("complementary", { name: "Threads and agents" });
  await rail.getByRole("button", { name: new RegExp(ROOM) }).click();
  await page.locator(".v2-crumb", { hasText: ROOM }).waitFor({ timeout: 5000 });
  const box = page.locator(".v2-main").getByRole("textbox", { name: "Message" });
  await box.fill(SAID);
  await box.press("Enter");
  const said = page.locator(".v2-main").getByText(SAID, { exact: true });
  await said.waitFor({ timeout: 15000 });
  if (await box.inputValue()) throw new Error(`the message box still holds "${await box.inputValue()}" after sending`);
  await page.reload();
  await page.locator(".v2-main .msg:not(.is-pending):not(.is-failed)").getByText(SAID, { exact: true }).waitFor({ timeout: 15000 });
  step(at);

  at = "Home lists the channel";
  await page.locator(".v2-side-head").click();
  await page.locator(".v2-index-row", { hasText: RENAMED }).waitFor({ timeout: 5000 });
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
