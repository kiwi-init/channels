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
channel, the palette takes back only an answer picked in the palette, and an answer you typed comes back to the text box.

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

try {
  const runs = await Promise.allSettled([access(), palette(), typed()]);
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
