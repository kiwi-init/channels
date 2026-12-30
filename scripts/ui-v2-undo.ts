import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Presses the real Undo buttons of the v2 look on the demo (no relay): a change of access can't be undone into another
channel, the palette takes back only an answer picked in the palette, an answer you typed comes back to the text box, a
sheet that closes keeps the Undo of what it still holds, and a channel made after its sheet closed doesn't open by itself.

  bun scripts/ui-v2-undo.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium`);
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
const HELD_MS = 5_000;
const mod = process.platform === "darwin" ? "Meta" : "Control";

const open = async (shot: string): Promise<Page> => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(5000);
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
  await page.locator(".v2").waitFor({ timeout: 15000 });
  return page;
};
const shows = (l: Locator, timeout = 3000) =>
  l
    .first()
    .waitFor({ timeout })
    .then(
      () => true,
      () => false,
    );
const gone = (l: Locator) =>
  l.waitFor({ state: "detached", timeout: 1000 }).then(
    () => true,
    () => false,
  );
const fills = async (l: Locator, value: string): Promise<boolean> => {
  const until = Date.now() + 2000;
  while ((await l.inputValue()) !== value) {
    if (Date.now() > until) return false;
    await Bun.sleep(20);
  }
  return true;
};
const personIn = (page: Page, name: string) => page.locator(".v2-person").filter({ has: page.locator(".v2-rail-name", { hasText: new RegExp(`^${name}$`) }) });

async function access(): Promise<void> {
  const page = await open("two-channels");
  const maya = personIn(page, "maya");
  const chip = maya.locator(".v2-person-chip");
  const go = async (title: string) => {
    await page
      .getByRole("navigation", { name: "Channels" })
      .getByRole("button", { name: new RegExp(`^${title}(,|$)`) })
      .click();
    await page.locator(".v2-bar-title", { hasText: title }).waitFor({ timeout: 5000 });
  };
  const said = async () => (await chip.innerText()).trim();
  await chip.click();
  await maya.getByRole("radio", { name: "Trusted" }).click();
  expect((await said()) === "Undo", "a change of access offers Undo");
  await go("Reedy");
  await maya.waitFor({ timeout: 5000 });
  const there = await said();
  expect(there === "Reads", `after a channel switch the same person there keeps their own access and shows no Undo (it says "${there}")`);
  if (there === "Undo") {
    await chip.click();
    expect((await said()) === "Reads", `Undo leaves the other channel's access alone (it says "${await said()}")`);
  }
  await go("kiwi");
  await maya.waitFor({ timeout: 5000 });
  expect((await said()) === "Trusted", "the change stays in its own channel");
  await page.close();
}

async function palette(): Promise<void> {
  const page = await open("channel");
  const maya = personIn(page, "maya");
  const removed = maya.getByText("Removed", { exact: true });
  const box = page.getByRole("dialog", { name: "Search" });
  const bar = box.locator(".v2-palette-held");
  const asks = box.locator(".v2-palette-row.is-ask");
  await page.keyboard.press(`${mod}+k`);
  await asks.first().waitFor({ timeout: 5000 });
  const before = await asks.count();
  await page.keyboard.press("Escape");

  await maya.locator(".v2-person-chip").click();
  await maya.getByRole("button", { name: "Remove" }).click();
  await page.keyboard.press(`${mod}+k`);
  await box.waitFor({ timeout: 5000 });
  expect(!(await bar.isVisible()), "a person being removed isn't shown in the palette as an answer");
  await page.keyboard.press(`${mod}+z`);
  expect(await removed.isVisible(), "the undo key in the palette leaves the removal alone");

  await asks.first().locator(".v2-palette-act").first().click();
  await page.keyboard.press(`${mod}+z`);
  await page.waitForTimeout(400);
  expect((await asks.count()) === before && !(await bar.isVisible()), "the undo key right after a pick in the palette takes that pick back");

  await asks.first().locator(".v2-palette-act").first().click();
  expect(await shows(bar), "an answer picked in the palette offers Undo there");
  await bar.getByRole("button", { name: "Undo" }).click();
  await bar.waitFor({ state: "detached", timeout: 3000 });
  expect((await asks.count()) === before, "Undo in the palette brings its own question back");
  expect(await shows(page.locator(".v2-person.is-removing"), 500), "and the removal still goes on");
  await page.close();
}

async function typed(): Promise<void> {
  const page = await open("channel");
  const text = page.locator(".composer textarea").first();
  const deck = page.locator(".v2-decide");
  const send = deck.getByRole("button", { name: "Send what I typed as the answer" });
  await deck.waitFor({ timeout: 5000 });
  const answer = "only on the test runner";
  await text.fill(answer);
  await send.click();
  expect(await fills(text, ""), "a typed answer leaves the text box while it is held");
  await deck.getByRole("button", { name: "Undo" }).click();
  expect(await fills(text, answer), "Undo gives the typed answer back to the text box");

  await send.click();
  await deck.getByRole("button", { name: "Undo" }).waitFor();
  await page.reload();
  await deck.waitFor();
  expect(await fills(text, answer), "a typed answer still held when the window closes is in the text box at the next start");

  const other = (await deck.locator(".v2-chip-label").nth(1).innerText()).trim();
  await send.click();
  await page.locator("[data-needs-opener]").first().click();
  const option = page.locator(".v2-needs-drawer button.ask-option", { hasText: other });
  await option.click();
  await option.waitFor({ state: "detached", timeout: HELD_MS - 1000 });
  expect(await fills(text, answer), "a held answer comes back when the question was answered elsewhere meanwhile");
  await page.waitForTimeout(HELD_MS);
  expect((await text.inputValue()) === answer && !(await deck.getByText("Answering").isVisible()), "and it isn't sent later");
  await page.close();
}

async function repos(): Promise<void> {
  const page = await open("channel-settings-github");
  const sheet = page.getByRole("dialog", { name: "Channel settings" });
  const strip = sheet.locator(".held-strip");
  const bar = sheet.locator(".v2-set-undo");
  const toast = page.locator(".toast.has-action");
  const remove = sheet.locator("button[aria-label^='Remove']");
  const tab = (name: string) => sheet.locator(".v2-sheet-side").getByRole("button", { name, exact: true }).click();
  const listed = async (name: string) => (await sheet.getByText(name, { exact: true }).count()) > 0;
  const first = "kiwi-init/channels";
  const second = "kiwi-init/electrobun-livewire";

  await remove.first().click();
  await strip.waitFor();
  await tab("Tasks");
  expect((await shows(bar)) && (await bar.innerText()).includes(first), "a repo being removed keeps its Undo on the sheet's other pages");
  await tab("GitHub");
  expect(await shows(strip), "and shows it in its row again when the page comes back");
  expect(!(await bar.isVisible()), "one Undo at a time: the page that shows it has no bar");
  await strip.getByRole("button", { name: "Undo" }).click();
  await strip.waitFor({ state: "detached" });

  await remove.first().click();
  await strip.waitFor();
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  expect((await shows(toast)) && (await toast.innerText()).includes(first), "closing the sheet keeps Undo in a message");
  const menu = page.locator(".rail-menu");
  await page
    .getByRole("navigation", { name: "Channels" })
    .getByRole("button", { name: /^landing/ })
    .click({ button: "right" });
  await menu.waitFor();
  await toast.getByRole("button", { name: "Undo" }).click();
  expect(await menu.isVisible(), "a press on Undo closes no menu");
  expect(!(await toast.isVisible()), "and ends its message");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  await page.waitForTimeout(HELD_MS + 300);
  await page.getByRole("button", { name: "Channel settings" }).click();
  await tab("GitHub");
  expect(await listed(first), "and that Undo keeps the repo");

  await remove.first().click();
  await strip.waitFor();
  await remove.first().click();
  await sheet.getByText(first, { exact: true }).waitFor({ state: "detached" });
  expect((await strip.innerText()).includes(second), "removing a second repo sends the first one and holds the second");
  await page.keyboard.press("Escape");
  await toast.waitFor();
  await page.getByRole("button", { name: "Channel settings" }).click();
  await tab("GitHub");
  await strip.getByRole("button", { name: "Undo" }).click();
  expect(await gone(toast), "a message ends with its change, also when that was taken back elsewhere");
  await page.close();
}

async function devices(): Promise<void> {
  const page = await open("settings-computers");
  const sheet = page.getByRole("dialog", { name: "Settings" });
  const undo = sheet.locator(".held-strip").getByRole("button", { name: "Undo" });
  const toast = page.locator(".toast.has-action");
  const forget = sheet.getByRole("button", { name: /^Forget/ });
  await forget.first().waitFor();
  for (let i = (await forget.count()) - 1; i >= 0 && !(await undo.isVisible()); i--) {
    await forget.nth(i).click();
    await shows(undo, 400);
  }
  expect(await undo.isVisible(), "forgetting a computer offers Undo");
  await sheet.locator(".v2-sheet-close").click();
  await sheet.waitFor({ state: "detached" });
  expect(await shows(toast), "closing Settings keeps the Undo of a computer being forgotten");
  await toast.getByRole("button", { name: "Undo" }).click();
  await page.waitForTimeout(HELD_MS + 300);
  expect(!(await toast.isVisible()), "and taking it back ends the message");
  await page.close();
}

async function away(): Promise<void> {
  const page = await open("two-channels");
  const title = page.locator(".v2-bar-title");
  const channel = (name: string) =>
    page
      .getByRole("navigation", { name: "Channels" })
      .getByRole("button", { name: new RegExp(`^${name}(,|$)`) })
      .click();
  await page.keyboard.press(`${mod}+f`);
  await page.locator(".v2-find input").fill("relay");
  await channel("Reedy");
  await page.locator(".v2-bar-title", { hasText: "Reedy" }).waitFor();
  expect((await page.locator(".v2-find").count()) === 0, "a search ends when the channel changes");
  await channel("kiwi");
  await page.locator(".v2-bar-title", { hasText: "kiwi" }).waitFor();
  expect((await page.locator(".v2-find").count()) === 0, "and doesn't come back with its channel");

  const leave = async () => {
    await page.keyboard.press(`${mod}+k`);
    const box = page.getByRole("dialog", { name: "Search" });
    await box.getByRole("combobox").fill("Reedy");
    await page.keyboard.press("Enter");
    await page.locator(".v2-bar-title", { hasText: "Reedy" }).waitFor();
  };
  await page.getByRole("button", { name: "New channel" }).first().click();
  const sheet = page.locator(".v2-new");
  await sheet.locator("input").first().fill("slow one");
  await sheet.getByRole("button", { name: "Invite one" }).click();
  await sheet.locator("button[type='submit']").click();
  await leave();
  await page
    .locator(".toast", { hasText: "slow one was made" })
    .waitFor()
    .catch(() => {
      // The checks below say what is missing.
    });
  expect((await title.innerText()).includes("Reedy"), "a channel that is made after its sheet closed doesn't pull the person away");
  expect(await shows(page.locator(".toast", { hasText: "slow one was made" })), "a message says that it was made");
  expect(await shows(page.getByRole("navigation", { name: "Channels" }).getByRole("button", { name: /^slow one/ })), "and is in the sidebar");
  await page.close();
}

try {
  const runs = await Promise.allSettled([access(), palette(), typed(), repos(), devices(), away()]);
  for (const run of runs) if (run.status === "rejected") fails.push(String(run.reason));
} finally {
  await browser.close();
  server.stop(true);
}

if (fails.length) {
  console.error(`\nv2 Undo check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 Undo check passed");
