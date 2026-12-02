import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "chromium";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=back-picker`);
  const modal = page.getByRole("dialog", { name: "Bring agents back" });
  const seats = modal.locator("label.back-seat");
  await seats.first().waitFor();
  const names = await modal.locator(".back-seat-name").allInnerTexts();
  expect(!names.some((n) => /moss|fern|reed/.test(n)), "members who left or were removed, and agents of a channel the owner closed, aren't listed");
  expect((await seats.count()) === 4, "the four agents that can start are listed, each with a checkbox");
  const ember = seats.filter({ hasText: "ember" });
  expect((await ember.count()) === 1 && !(await ember.locator("input").isChecked()), "an agent that stopped after this computer started is offered, unchecked");
  expect((await ember.innerText()).includes("it stopped at 14:05, after this computer started: its session's process ended"), "its row says when and why it stopped");
  expect((await seats.filter({ hasText: "builder" }).filter({ hasText: "@atlas" }).count()) === 1, "a row shows the nickname with the handle");

  const folds = modal.locator("details.back-still");
  expect((await folds.count()) === 3, "the agents that can't start, the ones on other tools and the ones already running are under three folds");
  const fold = folds.filter({ hasText: "Can't start from here" });
  const still = fold.locator(".back-seat.is-still");
  expect(!(await still.first().isVisible()), "the fold starts closed");
  expect((await fold.locator("summary").innerText()).includes("(1)"), "the fold's line counts the agents under it");
  await fold.locator("summary").click();
  await still.first().waitFor({ state: "visible" });
  const dune = still.filter({ hasText: "@dune" });
  expect((await dune.count()) === 1 && (await dune.innerText()).includes("joined from a plain terminal"), "an agent that can't start says why on its own row");
  expect((await dune.locator(".back-seat-channel").innerText()) === "site", "a row that can't start names its channel");
  expect((await still.filter({ hasText: "@lead" }).count()) === 0, "a running agent isn't one that can't start");
  expect((await still.filter({ hasText: /@sage|@orbit/ }).count()) === 0, "an agent on another tool isn't a row under Can't start");
  expect((await fold.locator("[title]").count()) === 0, "no reason hides in a tooltip");
  const tools = folds.filter({ hasText: "on other tools" });
  expect((await tools.locator("summary").innerText()).trim() === "2 agents on other tools: start these yourself", "the agents on other tools are one line");
  await tools.locator("summary").click();
  const toolRows = tools.locator(".back-seat.is-still");
  await toolRows.first().waitFor({ state: "visible" });
  expect(/^second-look\s*@sage\|helper\s*@orbit$/.test((await toolRows.locator(".back-seat-name").allInnerTexts()).join("|")), "the line opens to their names");
  expect((await toolRows.locator(".back-seat-path").allInnerTexts()).join("|") === "~/code/kiwi|~/code/site", "and their folders");
  const running = folds.filter({ hasText: "Already running" });
  expect((await running.locator("summary").innerText()).includes("(1)"), "the running fold counts the agents already running");
  await running.locator("summary").click();
  const lead = running.locator(".back-seat.is-still").filter({ hasText: "lead" });
  await lead.first().waitFor({ state: "visible" });
  expect((await lead.locator(".back-seat-channel").innerText()) === "kiwi", "a running agent's row names its channel");

  await seats.filter({ hasText: "@win" }).locator("input").uncheck();
  const start = modal.getByRole("button", { name: "Start 2 in tmux" });
  expect((await start.count()) === 1, "unchecking an agent leaves two to start");
  await page.evaluate(() => sessionStorage.clear());
  await start.click();
  const results = modal.locator(".back-results .back-seat.is-result");
  await results.first().waitFor();
  const sent = await page.evaluate((key) => sessionStorage.getItem(key), "kiwi.demo.back.picks");
  expect(
    sent ===
      JSON.stringify([
        { channel: "kiwi", handle: "atlas" },
        { channel: "site", handle: "scout" },
      ]),
    `Start hands the bridge exactly the checked agents (got ${sent})`,
  );
  expect(await modal.isVisible(), "after Start the modal stays open with a row per agent sent");
  const row = (name: string) => results.filter({ hasText: name });
  await modal.locator('[data-result="restored"]').first().waitFor();
  expect((await results.count()) === 2, "only the two agents sent get a result row");
  expect((await row("@atlas").getAttribute("data-result")) === "restored" && (await row("@atlas").innerText()).includes("Back"), "an agent that answered says Back");
  expect((await row("@atlas").innerText()).includes("builder"), "a result row keeps the nickname");
  const scout = row("scout");
  expect((await scout.getAttribute("data-result")) === "waiting" && (await scout.innerText()).includes("Started, no answer yet"), "an agent with no answer yet says so");
  expect((await scout.locator(".back-seat-channel").innerText()) === "site", "a result row names its channel");
  await modal.locator('.back-seat[data-result="waiting"]').waitFor({ state: "detached", timeout: 10_000 });
  expect((await scout.getAttribute("data-result")) === "restored", "the row changes to Back when its answer comes, with the modal still open");
  await modal.locator(".modal-foot").getByRole("button", { name: "Close" }).click();
  await modal.waitFor({ state: "detached" });

  await page.goto(`http://127.0.0.1:${server.port}/?shot=back-picker`);
  await seats.first().waitFor();
  await modal.getByRole("button", { name: "Start 3 in tmux" }).click();
  const win = row("@win");
  await modal.locator('[data-result="silent"]').waitFor();
  const winText = await win.innerText();
  expect(winText.includes("Started, but it isn't answering") && winText.includes("API Error: 401"), "an agent that isn't answering says so, with its error line");
  expect((await win.locator("code").innerText()).startsWith("cd ~/code/kiwi && claude --resume "), "it gives the command to start it by hand");
  expect((await win.getByRole("button", { name: "Copy" }).count()) === 1, "the command has a copy button");
  const box = await modal.boundingBox();
  const inside = async (what: string, at: Promise<{ x: number; width: number } | null>) => {
    const b = await at;
    expect(!!box && !!b && b.x >= box.x && b.x + b.width <= box.x + box.width, `${what} sits inside the modal, not pushed past its edge by a long command`);
  };
  await inside("the copy button", win.getByRole("button", { name: "Copy" }).boundingBox());
  await inside("the Close button", modal.locator(".modal-foot").getByRole("button", { name: "Close" }).boundingBox());
  await inside("the row's channel", win.locator(".back-seat-channel").boundingBox());
  expect((await win.locator(".back-seat-place").innerText()) === "in kiwi:3", "a result row names the place it started in");
  expect(!(await win.locator("code").innerText()).includes(", in "), "the hand-start command comes without the place");
  await modal.locator(".modal-foot").getByRole("button", { name: "Close" }).click();
  await modal.waitFor({ state: "detached" });

  await page.goto(`http://127.0.0.1:${server.port}/?shot=back-picker`);
  await seats.first().waitFor();
  const needs = modal.locator("section.back-needs");
  expect((await needs.count()) === 1 && (await needs.isVisible()), "a seat that needs its launcher is asked in the open, not under the fold");
  expect((await needs.innerText()).includes("writer starts through its own command. Type it once (for example claude-glm)."), "it says in plain words what to type");
  expect(!/ANTHROPIC|_TOKEN|_URL/.test(await needs.innerText()), "it names no environment variable");
  const unrecorded = modal.locator(".back-seat-wrap").filter({ hasText: "@win" });
  expect((await unrecorded.innerText()).includes("Its launch wasn't recorded"), "a seat with no launch record says so on its row");
  expect((await unrecorded.getByRole("button", { name: "Set launcher" }).count()) === 1, "and offers a launcher");
  const field = needs.getByRole("textbox", { name: "The command you start writer with" });
  const fieldBox = await field.boundingBox();
  const saveBox = await needs.getByRole("button", { name: "Save" }).boundingBox();
  expect(
    !!fieldBox && !!saveBox && fieldBox.height >= saveBox.height - 1 && fieldBox.width > 200,
    `the launcher field is as tall as its Save button and wide enough to type in (got ${fieldBox?.width}x${fieldBox?.height})`,
  );
  await field.fill("nope");
  await needs.getByRole("button", { name: "Save" }).click();
  await needs.getByRole("status").waitFor();
  expect((await needs.getByRole("status").innerText()).startsWith("Not saved: nope isn't a command"), "a refused launcher says why in kiwi up's words and stays asked");
  await page.evaluate(() => sessionStorage.removeItem("kiwi.demo.back.launcher"));
  await field.fill("claude-work --fast");
  await needs.getByRole("button", { name: "Save" }).click();
  await needs.waitFor({ state: "detached" });
  const kept = await page.evaluate((key) => sessionStorage.getItem(key), "kiwi.demo.back.launcher");
  expect(kept === JSON.stringify({ seat: { channel: "kiwi", handle: "quill" }, words: "claude-work --fast" }), `Save hands the bridge that seat and those words (got ${kept})`);
  const quill = modal.locator(".back-seat-wrap").filter({ hasText: "@quill" });
  expect((await quill.locator("input[type=checkbox]").count()) === 1, "once its launcher is kept, the seat can start and is checked");
  expect((await quill.getByRole("status").innerText()) === "Saved: kiwi up starts it with claude-work --fast.", "the row says what was saved and which kind it found");
  expect((await modal.getByRole("button", { name: "Start 4 in tmux" }).count()) === 1, "it counts toward Start");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=back-picker`);
  await seats.first().waitFor();
  for (const name of ["@atlas", "@win", "scout"]) await seats.filter({ hasText: name }).locator("input").uncheck();
  await seats.filter({ hasText: "ember" }).locator("input").check();
  await page.evaluate(() => sessionStorage.clear());
  await modal.getByRole("button", { name: "Start 1 in tmux" }).click();
  await results.first().waitFor();
  const picked = await page.evaluate((key) => sessionStorage.getItem(key), "kiwi.demo.back.picks");
  expect(picked === JSON.stringify([{ channel: "site", handle: "ember" }]), `checking the stopped agent alone hands the bridge just that agent (got ${picked})`);
  await modal.locator('[data-result="restored"]').first().waitFor();
  expect((await row("ember").getAttribute("data-result")) === "restored", "the agent that stopped this boot comes back");
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} failed`);
  process.exit(1);
}
