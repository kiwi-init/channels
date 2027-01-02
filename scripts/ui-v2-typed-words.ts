import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Types into the sheets of the demo (no relay) with real keys, leaves by every way out (Escape, the close button, a click beside
the sheet, another section, Close from the desktop menu or its key, the palette, an invite link) and checks that the words are there when
the sheet opens again, that Save and Cancel leave none behind, that a refused save keeps them, and that somebody else's change to
the same words is shown before anything is replaced.

  bun scripts/ui-v2-typed-words.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium
  bun scripts/ui-v2-typed-words.ts --url http://localhost:5175         the running bun run ui:dev instead of a build`);
  process.exit(0);
}

const url = flag("--url");
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!url && !existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const path = decodeURIComponent(new URL(req.url).pathname);
    const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
    return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
  },
});
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

const SHEET = ".v2-sheet";
const WORDS = "words typed and not saved";

async function open(browser: Browser, shot: string, until = ".v2-scrim"): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.setDefaultTimeout(5000);
  await pageErrors(page, (e) => fails.push(`${shot} threw: ${e}`));
  await page.goto(`${url ?? `http://127.0.0.1:${server.port}`}/?shot=${shot}`);
  await page.locator(until).first().waitFor({ timeout: 15000 });
  return page;
}

const gone = (page: Page, what: string) =>
  page
    .locator(what)
    .waitFor({ state: "detached", timeout: 2000 })
    .then(
      () => true,
      () => false,
    );
const section = (page: Page, name: string) => page.locator(".v2-sheet-side button").filter({ hasText: name }).click();
const reopen = async (page: Page) => {
  await page.getByRole("button", { name: "Channel settings" }).first().click();
  await page.locator(SHEET).waitFor();
};
const closeFromMenu = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("demo:close-command")));
const elsewhere = async (page: Page) => {
  await page.keyboard.press("Control+K");
  await page.locator(".v2-scrim.is-palette input").click();
  await page.keyboard.type("landing");
  await page.keyboard.press("Enter");
  await gone(page, SHEET);
  await page.locator(".v2-side-row").filter({ hasText: "kiwi" }).first().click();
};
const beside = (page: Page) => page.mouse.click(8, 450);

const LEAVE: readonly (readonly [string, (page: Page) => Promise<unknown>])[] = [
  ["the close button", (page) => page.locator(".v2-sheet-close").click()],
  ["Close from the desktop menu", closeFromMenu],
  ["another channel from the palette", elsewhere],
  [
    "Escape, twice",
    async (page) => {
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    },
  ],
];

async function editedNote(browser: Browser) {
  for (const [how, leave] of LEAVE) {
    const page = await open(browser, "channel-settings-memory");
    await page.locator(".v2-mem-head").first().click();
    const note = page.locator("textarea.v2-mem-text");
    await note.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(WORDS);
    await leave(page);
    expect(await gone(page, SHEET), `an edited note: ${how} closes the sheet`);
    await reopen(page);
    expect((await page.locator(".v2-sheet-side .v2-sheet-kept").count()) === 1, `an edited note: after ${how}, the sheet marks one section`);
    await section(page, "Memory");
    expect((await note.inputValue()).endsWith(WORDS), `an edited note: after ${how}, its words are back`);
    await page.close();
  }

  const page = await open(browser, "channel-settings-memory");
  await page.locator(".v2-mem-head").first().click();
  const note = page.locator("textarea.v2-mem-text");
  await note.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await section(page, "Memory");
  await beside(page);
  expect(await page.locator(SHEET).isVisible(), "an edited note: the tab already open, then a click beside the sheet, leaves it open");
  expect((await note.inputValue()).endsWith(WORDS), "an edited note: and its words stay");
  await section(page, "General");
  await beside(page);
  expect(await gone(page, SHEET), "an edited note: from another section, a click beside the sheet closes it");
  await reopen(page);
  await section(page, "Memory");
  expect((await note.inputValue()).endsWith(WORDS), "an edited note: and its words are back");
  await page.locator(".v2-mem-save").click();
  expect((await page.locator(".v2-sheet-kept").count()) === 0, "a saved note leaves no mark");
  await page.close();
}

async function otherWords(browser: Browser) {
  const page = await open(browser, "channel-settings-memory");
  await page.locator(".v2-mem-new").click();
  await page.keyboard.type("focus probe");
  await page.keyboard.press("Tab");
  await page.keyboard.type(WORDS);
  await closeFromMenu(page);
  expect(await gone(page, SHEET), "a new note: Close from the desktop menu closes the sheet");
  await reopen(page);
  await section(page, "Memory");
  const fresh = page.locator("form.v2-mem-note textarea");
  expect((await page.locator(".v2-mem-name").inputValue()) === "focus probe" && (await fresh.inputValue()) === WORDS, "a new note: its topic and words are back");
  await page.locator("form.v2-mem-note .v2-rail-act").click();
  await page.locator(".v2-mem-new").click();
  expect((await fresh.inputValue()) === "", "a new note: Cancel drops the words");

  await section(page, "Overview");
  await page.locator(".v2-ov-instr-head .v2-rail-act").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await closeFromMenu(page);
  await gone(page, SHEET);
  await reopen(page);
  expect((await page.locator(".v2-ov-text").inputValue()).endsWith(WORDS), "instructions: their words are back after Close from the desktop menu");
  await page.locator(".v2-ov-acts .v2-rail-act").click();
  await page.locator(".v2-ov-instr-head .v2-rail-act").click();
  expect(!(await page.locator(".v2-ov-text").inputValue()).includes(WORDS), "instructions: Cancel drops the words");
  await page.locator(".v2-ov-acts .v2-rail-act").click();

  await section(page, "Routing");
  await page.locator("button.v2-hand-brief").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await closeFromMenu(page);
  await gone(page, SHEET);
  await reopen(page);
  await section(page, "Routing");
  expect((await page.locator("button.v2-hand-brief").first().innerText()).endsWith(WORDS), "a role's description: Close from the desktop menu saves it, as leaving the field does");
  await page.close();
}

const refuseSaves = (page: Page, on: boolean | number) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("demo:refuse-saves", { detail })), on);
const holdSaves = (page: Page, on: boolean) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("demo:hold-saves", { detail })), on);
const someone = (page: Page, detail: object) => page.evaluate((part) => window.dispatchEvent(new CustomEvent("demo:someone", { detail: part })), detail);
const marks = (page: Page) => page.locator(".v2-sheet-kept").count();

async function somebodyElse(browser: Browser) {
  const page = await open(browser, "channel-settings-memory");
  const head = page.locator(".v2-mem-head").first();
  const topic = await head.locator(".v2-mem-topic").innerText();
  const row = page.locator(".v2-mem-note").filter({ has: page.locator(".v2-mem-topic", { hasText: new RegExp(`^${topic}$`) }) });
  const note = row.locator("textarea");
  const save = row.locator(".v2-mem-save");
  const fact = (value: string | null) => someone(page, { kind: "fact", code: "kiwi", by: "maya", key: `memory.${topic}`, value });

  await head.click();
  await note.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" ");
  expect((await marks(page)) === 0 && (await save.isDisabled()), "a space at the end is no change: no mark, nothing to save");
  await page.keyboard.type(WORDS);
  expect((await marks(page)) === 1, "words after it are a change");

  await note.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true })));
  expect(await note.isVisible(), "Escape that belongs to the input method leaves the note open");

  await refuseSaves(page, true);
  await save.click();
  await page.waitForTimeout(100);
  expect((await note.inputValue()).endsWith(WORDS) && (await marks(page)) === 1, "a refused save keeps the words and the mark");
  await refuseSaves(page, false);

  const mine = await note.inputValue();
  await fact(mine);
  await fact("what maya wrote first");
  expect((await note.inputValue()) === "what maya wrote first" && (await marks(page)) === 0, "words somebody else saved are saved: a later change does not bring them back");
  await note.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await fact("what maya wrote");
  const moved = row.locator(".v2-moved");
  await moved.waitFor();
  expect((await moved.innerText()).includes("what maya wrote"), "somebody else's change is shown next to the words");
  expect((await note.inputValue()).endsWith(WORDS) && (await save.innerText()) === "Save mine instead", "and replacing it takes a button that says so");
  await moved.locator("button").click();
  expect((await note.inputValue()) === "what maya wrote" && (await marks(page)) === 0, "Drop mine shows what the note says now");
  expect(await note.evaluate((el) => el === document.activeElement), "and the keyboard stays in the note");

  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await fact(null);
  await moved.waitFor();
  expect((await note.inputValue()).endsWith(WORDS), "a note somebody removed keeps the words typed in it");
  await save.click();
  await moved.waitFor({ state: "detached" });
  expect((await note.inputValue()).endsWith(WORDS) && (await marks(page)) === 0, "and saving puts it back");

  await page.locator(".v2-mem-new").click();
  await page.keyboard.type("refused probe");
  await page.keyboard.press("Tab");
  await page.keyboard.type(WORDS);
  await refuseSaves(page, true);
  await page.locator("form.v2-mem-note .v2-mem-save").click();
  await page.waitForTimeout(100);
  expect((await page.locator("form.v2-mem-note textarea").inputValue()) === WORDS, "a new note: a refused save keeps it");
  await refuseSaves(page, false);
  await page.locator("form.v2-mem-note .v2-mem-save").click();
  await page.locator("form.v2-mem-note").waitFor({ state: "detached" });
  expect((await page.locator(".v2-mem-note.is-open .v2-mem-topic").innerText()) === "refused-probe", "a new note: the next save goes through");

  await section(page, "Overview");
  await page.locator(".v2-ov-instr-head .v2-rail-act").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await someone(page, { kind: "goal", code: "kiwi", text: "what maya set" });
  await page.locator(".v2-ov .v2-moved").waitFor();
  expect((await page.locator(".v2-ov .v2-moved").innerText()).includes("what maya set"), "instructions: somebody else's change is shown");
  await refuseSaves(page, true);
  await page.locator(".v2-ov .v2-mem-save").click();
  await page.waitForTimeout(100);
  expect((await page.locator(".v2-ov-text").inputValue()).endsWith(WORDS), "instructions: a refused save keeps the words");
  await refuseSaves(page, false);
  await page.locator(".v2-ov .v2-mem-save").click();
  await page.locator(".v2-ov-text").waitFor({ state: "detached" });
  expect((await page.locator(".v2-ov-goal").innerText()).endsWith(WORDS) && (await marks(page)) === 0, "instructions: the next save goes through and leaves no mark");

  await page.close();
}

async function scheduling(browser: Browser) {
  const page = await open(browser, "channel-settings-schedules");
  const fact = (value: string | null) => someone(page, { kind: "fact", code: "kiwi", by: "jow", key: "schedule.probe", value });
  const row = page.locator(".v2-sched-list > li").filter({ hasText: "probe" });
  const form = page.locator("form.v2-sched-card");
  const task = form.locator("textarea");
  const time = form.locator('input[type="time"]');
  const save = form.locator(".v2-sched-save");
  const type = async () => {
    await task.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(` ${WORDS}`);
  };
  const back = async () => {
    await closeFromMenu(page);
    await gone(page, SHEET);
    await reopen(page);
  };

  await page.locator(".v2-sched-new").click();
  await page.keyboard.type("nightly probe");
  await page.keyboard.press("Tab");
  await page.keyboard.type(WORDS);
  await back();
  expect((await marks(page)) === 1, "a new schedule: the sheet marks its section");
  await section(page, "Schedules");
  expect((await form.locator("input").first().inputValue()) === "nightly probe" && (await task.inputValue()) === WORDS, "a new schedule: its name and words are back");
  await form.locator("button.v2-rail-act").last().click();
  expect((await form.count()) === 0 && (await marks(page)) === 0, "a new schedule: Cancel drops them");

  await fact("weekdays 09:00 tz=Asia/Tokyo | sort the issues");
  await row.locator(".v2-sched-foot .v2-rail-act").click();
  await type();
  await back();
  await fact("weekdays 15:00 tz=Asia/Tokyo | sort the issues");
  await section(page, "Schedules");
  expect((await task.inputValue()).endsWith(WORDS), "a schedule: its words are back");
  expect((await time.inputValue()) === "15:00" && (await form.locator(".v2-moved").count()) === 0, "a schedule: the time somebody else set meanwhile is there, and nothing is asked");
  await refuseSaves(page, true);
  await save.click();
  await page.waitForTimeout(100);
  expect((await task.inputValue()).endsWith(WORDS), "a schedule: a refused save keeps the words");
  await refuseSaves(page, false);
  await save.click();
  await form.waitFor({ state: "detached" });
  expect((await row.innerText()).includes("15:00") && (await row.innerText()).includes(WORDS), "a schedule: saving keeps their time and adds the words");

  await row.locator(".v2-sched-foot .v2-rail-act").click();
  await type();
  await fact("weekdays 15:00 tz=Asia/Tokyo | what maya wrote");
  await form.locator(".v2-moved").waitFor();
  expect(
    (await form.locator(".v2-moved").innerText()).includes("what maya wrote") && (await save.innerText()) === "Save mine instead",
    "a schedule: the same words changed by somebody else are shown first",
  );
  await form.locator(".v2-moved button").click();
  expect((await task.inputValue()) === "what maya wrote" && (await marks(page)) === 0, "a schedule: Drop mine shows theirs");

  await fact("weekdays 15:00 tz=Asia/Tokyo off | what maya wrote");
  await type();
  await fact(null);
  await form.locator(".v2-moved").waitFor();
  expect((await form.locator(".v2-sched-tz").innerText()) === "Asia/Tokyo", "a removed schedule: the form keeps its time zone");
  await task.click();
  await page.keyboard.press("Escape");
  expect((await form.count()) === 0 && (await row.innerText()).includes("Not saved"), "a removed schedule: Escape closes the form, the row stays");
  await row.locator(".v2-rail-act").click();
  await save.click();
  await form.waitFor({ state: "detached" });
  expect((await row.locator(".v2-sched-switch").getAttribute("aria-checked")) === "false", "a removed schedule: saved again, it is still paused");
  expect((await marks(page)) === 0, "a removed schedule: and leaves no mark");

  const rename = async (name: string) => {
    await row.locator(".v2-sched-foot .v2-rail-act").click();
    await form.locator("input").first().fill(name);
    await holdSaves(page, true);
    await save.click();
  };
  const names = async () => (await page.locator(".v2-sched-list .v2-sched-name").allInnerTexts()).filter((n) => n.includes("probe"));
  await fact("weekdays 09:00 tz=Asia/Tokyo | sort the issues");
  await rename("second-probe");
  await fact("weekdays 09:00 tz=Asia/Tokyo off | sort the issues");
  await holdSaves(page, false);
  await form.waitFor({ state: "detached" });
  await page.getByText("Both are there now").waitFor();
  expect((await names()).join() === "probe,second-probe", "a new name: the old one, paused by somebody else meanwhile, is kept, and that is said");
  await someone(page, { kind: "fact", code: "kiwi", by: "jow", key: "schedule.second-probe", value: null });
  await fact("weekdays 09:00 tz=Asia/Tokyo | sort the issues");
  await rename("fourth-probe");
  await form.locator(".v2-sched-acts > .v2-rail-act").last().click();
  await holdSaves(page, false);
  await row.nth(1).waitFor();
  await page.waitForTimeout(100);
  expect((await names()).join() === "fourth-probe,probe", "a new name: cancelled while it is saved, the old one is kept");
  await someone(page, { kind: "fact", code: "kiwi", by: "jow", key: "schedule.fourth-probe", value: null });
  await rename("third-probe");
  await holdSaves(page, false);
  await form.waitFor({ state: "detached" });
  await page.waitForTimeout(100);
  expect((await names()).join() === "third-probe", "a new name: an untouched old one goes");
  await someone(page, { kind: "fact", code: "kiwi", by: "jow", key: "schedule.third-probe", value: null });

  await fact("weekdays 09:00 tz=Asia/Tokyo | sort the issues");
  await row.locator(".v2-sched-foot .v2-rail-act").click();
  await type();
  await holdSaves(page, true);
  await refuseSaves(page, true);
  await save.click();
  await fact("weekdays 09:00 tz=Europe/London off | sort the issues");
  await form.locator(".v2-sched-tz", { hasText: "Europe/London" }).waitFor();
  await fact(null);
  await holdSaves(page, false);
  await form.locator(".v2-moved").waitFor();
  await refuseSaves(page, false);
  expect((await form.locator(".v2-sched-tz").innerText()) === "Europe/London", "a refused save: what somebody else set meanwhile is in the form");
  await save.click();
  await form.waitFor({ state: "detached" });
  expect((await row.locator(".v2-sched-switch").getAttribute("aria-checked")) === "false", "a refused save: the schedule paused meanwhile does not start again");
  await page.close();
}

async function newRole(browser: Browser) {
  const page = await open(browser, "channel-settings-routing");
  const text = "someone who counts the beans";
  const box = page.locator(".v2-route-add-input");
  const add = page.locator(".v2-hand-spot.is-add .v2-rail-more");
  const act = (name: string) => page.locator(".v2-route-add-read").getByRole("button", { name, exact: true });
  const spots = async () => (await page.locator("[data-spot]").evaluateAll((all) => all.map((el) => el.getAttribute("data-spot") ?? ""))).filter((name) => name.startsWith("counts"));
  await add.click();
  await page.keyboard.type(text);
  await closeFromMenu(page);
  await gone(page, SHEET);
  await reopen(page);
  expect((await marks(page)) === 1, "a new role: the sheet marks its section");
  await section(page, "Routing");
  expect((await box.inputValue()) === text, "a new role: its words are back");
  await box.click();
  await page.keyboard.press("Escape");
  expect((await box.count()) === 0 && (await add.innerText()).includes("Not saved"), "a new role: Escape closes the form and keeps the words");
  await add.click();
  await act("Cancel").click();
  expect((await box.count()) === 0 && (await marks(page)) === 0, "a new role: Cancel drops them");

  await add.click();
  await page.keyboard.type(text);
  await refuseSaves(page, true);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  expect((await box.inputValue()) === text && (await spots()).length === 0, "a new role: a refused save keeps the words");
  await refuseSaves(page, 1);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(100);
  expect((await box.inputValue()) === text && (await spots()).join() === "counts", "a new role: when only its first part is saved, the words stay");
  await refuseSaves(page, false);
  await page.keyboard.press("Enter");
  await box.waitFor({ state: "detached" });
  expect((await spots()).join() === "counts" && (await marks(page)) === 0, "a new role: the next save finishes that role and makes no second one");
  expect((await page.locator('[data-spot="counts"]').innerText()).includes(text), "a new role: with its description");
  await page.locator(".v2-route-undo button").click();
  await page.locator('[data-spot="counts"]').waitFor({ state: "detached" });
  expect((await spots()).length === 0, "a new role: Undo takes all of it back");

  const fact = (key: string, value: string | null) => someone(page, { kind: "fact", code: "kiwi", by: "maya", key, value });
  const spot = page.locator('[data-spot="counts"]');
  await add.click();
  await page.keyboard.type(text);
  await refuseSaves(page, 1);
  await page.keyboard.press("Enter");
  await spot.waitFor();
  await refuseSaves(page, false);
  await fact("role.counts", "codex");
  await fact("brief.counts", "counts the tea");
  await fact("areas.counts", "src/tea");
  await page.locator(".v2-route-add .v2-moved").waitFor();
  expect(
    (await page.locator(".v2-route-add .v2-moved").innerText()).includes("counts the tea") && (await act("Save mine instead").count()) === 1,
    "a begun role: what somebody else wrote is shown first",
  );
  await act("Save mine instead").click();
  await box.waitFor({ state: "detached" });
  const mine = await spot.innerText();
  expect(mine.includes(text) && mine.includes("src/tea") && mine.includes("Codex"), "a begun role: my words are saved, their folders and model stay");
  await page.locator(".v2-route-undo button").click();
  await spot.getByText("counts the tea").waitFor();
  const back = await spot.innerText();
  expect(back.includes("src/tea") && back.includes("Codex"), "a begun role: Undo gives their words back and leaves the rest");

  await fact("role.counts", null);
  await fact("brief.counts", null);
  await fact("areas.counts", null);
  await spot.waitFor({ state: "detached" });
  const begin = async (parts: number) => {
    await add.click();
    await page.keyboard.type("someone who counts the beans in src/beans/");
    await refuseSaves(page, parts);
    await page.keyboard.press("Enter");
    await spot.getByText("counts the beans").waitFor();
    await page.locator(".v2-route-add-input:not([readonly])").waitFor();
    await refuseSaves(page, false);
  };
  const notice = page.locator(".v2-route-add .v2-moved");
  await begin(2);
  await fact("brief.counts", null);
  await notice.waitFor();
  expect((await notice.innerText()).includes("was removed"), "a begun role: a description somebody removed is shown as removed");
  await act("Save mine instead").click();
  await box.waitFor({ state: "detached" });
  expect((await spot.innerText()).includes("counts the beans"), "a begun role: it comes back only when I say so");
  await fact("brief.counts", null);
  await spot.getByText("counts the beans").waitFor({ state: "detached" });
  await page.locator(".v2-route-undo button").click();
  await page.waitForTimeout(200);
  expect((await spot.count()) === 0, "a begun role: Undo doesn't bring back what somebody removed");
  await page.close();
}

async function joining(browser: Browser) {
  const page = await open(browser, "join");
  const name = page.locator(".v2-new-field input");
  const toName = async () => {
    await page.locator(".v2-new-go").click();
    await page.locator(".v2-join-change, .v2-new-foot .v2-new-quiet").first().waitFor();
  };
  const joinAgain = async () => {
    await page.keyboard.press("Control+K");
    await page.locator(".v2-scrim.is-palette input").click();
    await page.keyboard.type("join");
    await page.keyboard.press("Enter");
    await page.locator(".v2-new").waitFor();
  };
  await name.click();
  await page.keyboard.type("kiwi://join/garden-1234");
  await toName();
  await page.locator(".v2-join-change").click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("typed-name");
  await closeFromMenu(page);
  expect(await gone(page, ".v2-new"), "joining: Close from the desktop menu closes the sheet");
  await joinAgain();
  expect((await name.inputValue()).includes("garden-1234"), "joining: the invite is back");
  await toName();
  await page.waitForTimeout(200);
  expect((await name.count()) === 1 && (await name.inputValue()) === "typed-name", "joining: the display name is back");
  await page.locator(".v2-new-foot .v2-new-quiet").click();
  await name.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("kiwi://join/orchard-5678");
  await toName();
  await page.waitForTimeout(200);
  expect((await name.count()) === 0 || (await name.inputValue()) !== "typed-name", "joining: another invite does not get that name");

  const look = async (invite: string) => {
    await name.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.type(invite);
    await page.keyboard.press("Enter");
  };
  await page.locator(".v2-new-foot .v2-new-quiet").click();
  await look("kiwi://join/slow-1234");
  await page.keyboard.type("5678");
  expect((await name.inputValue()) === "kiwi://join/slow-1234", "joining: the invite can't change while it is looked up");
  await page.keyboard.press("Escape");
  expect(await gone(page, ".v2-new"), "joining: Escape closes the sheet during the lookup");
  await page.waitForTimeout(1700);
  expect((await page.locator(".v2-new").count()) === 0, "joining: and the late answer does not bring it back");
  await joinAgain();
  expect((await name.inputValue()) === "kiwi://join/slow-1234", "joining: the invite is still there");
  await look("kiwi://join/slow-silent");
  await page.locator(".v2-new-failed").waitFor();
  await page.keyboard.type("9");
  expect((await name.inputValue()) === "kiwi://join/slow-silent9", "joining: a relay that doesn't answer gives the field back");

  const link = (invite: string) => page.evaluate((detail) => window.dispatchEvent(new CustomEvent("demo:invite-link", { detail })), invite);
  const asked = page.locator(".v2-new-mono");
  await link("kiwi://join/slow-first");
  await link("kiwi://join/second-link");
  await page.locator(".v2-join-change").waitFor();
  await page.waitForTimeout(1700);
  await page.locator(".v2-new-foot .v2-new-quiet").click();
  expect((await asked.inputValue()) === "kiwi://join/second-link", "joining: a second invite link takes the place of the first, also when the first answers last");
  await asked.fill("kiwi://join/other");
  await link("kiwi://join/second-link");
  await page.locator(".v2-join-change").waitFor();
  await page.locator(".v2-new-go").click();
  expect(await gone(page, ".v2-new"), "joining: the same link opened again counts, and asking closes the sheet");
  expect((await page.locator(".v2-side-row").filter({ hasText: "maya's channel" }).count()) === 1, "joining: and only that channel was asked");
  await page.close();
}

const DRAWER = ".v2-needs-drawer";

async function drawer(browser: Browser, shot: string): Promise<[Page, () => Promise<unknown>]> {
  const page = await open(browser, shot, "[data-needs-opener]");
  const show = async () => {
    await page.locator("[data-needs-opener]").first().click();
    await page.locator(DRAWER).waitFor();
  };
  await show();
  return [page, show];
}

async function answering(browser: Browser) {
  const [ask, askAgain] = await drawer(browser, "channel");
  const answer = ask.locator(`${DRAWER} .ask-other input`).first();
  await ask.locator(DRAWER).getByRole("button", { name: "Something else" }).first().click();
  await ask.keyboard.type(WORDS);
  await closeFromMenu(ask);
  expect(await gone(ask, DRAWER), "an answer: Close from the desktop menu closes the list of questions");
  await askAgain();
  expect((await answer.inputValue({ timeout: 2000 }).catch(() => "")) === WORDS, "an answer: its words are back");
  await answer.press("Enter");
  await answer.waitFor({ state: "detached" });
  await ask.close();
}

async function sameQuestionTwice(browser: Browser) {
  const [page, show] = await drawer(browser, "channel");
  const inList = page.locator(`${DRAWER} .ask`).filter({ hasText: "Only on Livewire" }).first();
  const inChat = page.locator(".v2-main .ask").filter({ hasText: "Only on Livewire" }).first();
  await inList.locator(".is-else").click();
  await page.keyboard.type(WORDS);
  await closeFromMenu(page);
  await gone(page, DRAWER);
  await inChat.locator(".is-else").click();
  const box = inChat.locator(".ask-other input");
  expect((await box.inputValue()) === WORDS, "a question shown twice: its card in the chat opens with the words typed in the list");
  await box.press("Escape");
  await show();
  await inList.locator(".is-else").click();
  expect((await inList.locator(".ask-other input").inputValue()) === "", "a question shown twice: Cancel clears them in both");
  await page.close();
}

async function stepping(browser: Browser) {
  const [step, stepAgain] = await drawer(browser, "step-card");
  const output = step.locator(`${DRAWER} .ask-step-answer textarea`).first();
  const why = step.locator(`${DRAWER} .ask-step-answer .ask-other input`).first();
  await output.fill(WORDS);
  await step.locator(DRAWER).getByRole("button", { name: "Can't do it" }).first().click();
  await step.keyboard.type("no login here");
  await closeFromMenu(step);
  await gone(step, DRAWER);
  await stepAgain();
  expect((await output.inputValue()) === WORDS && (await why.inputValue({ timeout: 2000 }).catch(() => "")) === "no login here", "a step: its output and the reason are back");
  await step.close();
}

async function editingTask(browser: Browser) {
  const page = await open(browser, "task", ".panel");
  const edit = async () => {
    await page.locator(".panel").getByRole("button", { name: /T12/ }).and(page.locator("[aria-haspopup=menu]")).first().click();
    await page.getByRole("menuitem", { name: "Edit" }).first().click();
    await page.locator("form.task-edit").waitFor();
  };
  const detail = page.locator("form.task-edit textarea");
  await edit();
  const was = await detail.inputValue();
  await detail.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(WORDS);
  await closeFromMenu(page);
  expect(await gone(page, "form.task-edit"), "a task: Close from the desktop menu closes its form first");
  expect(await page.locator(".panel").isVisible(), "a task: and the panel behind it stays");
  await edit();
  expect((await detail.inputValue()).endsWith(WORDS), "a task: its words are back");
  await someone(page, { kind: "task", code: "kiwi", task: 12, detail: "what maya wrote" });
  const moved = page.locator("form.task-edit .v2-moved");
  await moved.waitFor();
  expect(
    (await moved.innerText()).includes("what maya wrote") && (await page.locator("form.task-edit button.is-primary").innerText()) === "Save mine instead",
    "a task: somebody else's change is shown before mine replaces it",
  );
  await someone(page, { kind: "task", code: "kiwi", task: 12, detail: was });
  await page.locator("form.task-edit button.is-quiet").click();
  await edit();
  expect((await detail.inputValue()) === was, "a task: Cancel drops the words");
  const save = page.locator("form.task-edit button.is-primary");
  const long = "x".repeat(10_001);
  await detail.fill(long);
  await save.click();
  await page.getByText("at most 10000 characters").first().waitFor();
  expect((await detail.inputValue()) === long, "a task: a text that is too long is said in the form, which stays open");
  await detail.fill(WORDS);
  await refuseSaves(page, true);
  await save.click();
  await gone(page, "form.task-edit");
  await edit();
  expect((await detail.inputValue()) === WORDS, "a task: a refused save keeps the words for the next time");
  await refuseSaves(page, false);
  await save.click();
  await gone(page, "form.task-edit");
  await someone(page, { kind: "task", code: "kiwi", task: 12, detail: "what maya wrote" });
  await edit();
  expect((await detail.inputValue()) === "what maya wrote", "a task: a saved one leaves none behind");
  await page.close();
}

async function editingMessage(browser: Browser) {
  const page = await open(browser, "task", ".panel .composer textarea");
  const box = page.locator(".panel .composer textarea").first();
  const text = page.locator(".panel textarea.msg-edit-text");
  await box.click();
  await page.keyboard.type("said before");
  await page.keyboard.press("Control+Enter");
  await page.locator(".panel .msg", { hasText: "said before" }).first().waitFor();
  await box.click();
  await page.keyboard.press("ArrowUp");
  await text.waitFor();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(` ${WORDS}`);
  await closeFromMenu(page);
  expect(await gone(page, ".panel"), "a message being edited: Close from the desktop menu closes the panel");
  await page.getByText("Add a dark mode toggle").first().click();
  await page.locator(".panel .composer textarea").first().waitFor();
  expect((await text.inputValue({ timeout: 2000 }).catch(() => "")) === `said before ${WORDS}`, "a message being edited: its words are back");
  await someone(page, { kind: "message", code: "kiwi", was: "said before", text: "said on the phone" });
  const moved = page.locator(".panel .msg-edit .v2-moved");
  await moved.waitFor();
  expect((await moved.innerText()).includes("said on the phone") && (await text.inputValue()).endsWith(WORDS), "a message being edited: what the phone made of it is shown next to the words");
  await moved.locator("button").click();
  expect((await text.inputValue()) === "said on the phone", "a message being edited: Drop mine shows what it says now");
  await text.fill(WORDS);
  await refuseSaves(page, true);
  await text.press("Enter");
  await gone(page, ".panel textarea.msg-edit-text");
  await page.locator(".panel .composer textarea").first().click();
  await page.keyboard.press("ArrowUp");
  await text.waitFor();
  expect((await text.inputValue()) === WORDS, "a message being edited: a refused save keeps the words for the next time");
  await refuseSaves(page, false);
  await text.press("Enter");
  await page.locator(".panel .msg", { hasText: WORDS }).first().waitFor();
  expect(await gone(page, ".panel textarea.msg-edit-text"), "a message being edited: the next save goes through");
  await page.close();
}

async function personality(browser: Browser) {
  const persona = await open(browser, "personality-editor", "form.persona-editor");
  const name = persona.locator("form.persona-editor input[maxlength]").first();
  await name.fill(WORDS);
  await closeFromMenu(persona);
  expect(await persona.locator(".discard-ask").isVisible(), "a personality: Close from the desktop menu asks first, as Escape does");
  await closeFromMenu(persona);
  expect((await persona.locator(".discard-ask").count()) === 0 && (await name.inputValue()) === WORDS, "a personality: pressed again, it goes on with the words there");
  await persona.close();
}

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
try {
  await Promise.all(
    [editedNote, otherWords, somebodyElse, scheduling, newRole, joining, answering, sameQuestionTwice, stepping, editingTask, editingMessage, personality].map((run) =>
      run(browser).catch((e: unknown) => {
        fails.push(`${run.name} stopped: ${String(e).split("\n").slice(0, 4).join(" ")}`);
      }),
    ),
  );
} finally {
  await browser.close();
  server.stop(true);
}

if (fails.length) {
  console.error(`\nv2 typed words check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 typed words check passed");
