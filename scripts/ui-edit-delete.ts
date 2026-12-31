import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit, type Locator } from "playwright-core";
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

const grown = (where: Locator, text: string) =>
  where.evaluate((root, words) => {
    const compose = root.querySelector<HTMLElement>(".compose");
    const area = compose?.querySelector("textarea");
    const row = [...root.querySelectorAll<HTMLElement>("article.msg")].find((m) => m.getBoundingClientRect().top > root.getBoundingClientRect().top + 60);
    let list: HTMLElement | null = row ?? null;
    while (list && !(list.scrollHeight > list.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(list).overflowY))) list = list.parentElement;
    const scroller = list;
    if (!compose || !area || !row || !scroller) throw new Error("no writing box, message or scrolling list here");
    const height = compose.offsetHeight;
    const top = row.getBoundingClientRect().top;
    area.focus({ preventScroll: true });
    document.execCommand("insertText", false, words);
    return new Promise<{ box: number; told: boolean; toEnd: number; moved: number }>((done) =>
      requestAnimationFrame(() => {
        const told = compose.parentElement?.style.getPropertyValue("--compose-h") === `${compose.offsetHeight}px`;
        setTimeout(() =>
          done({
            box: compose.offsetHeight - height,
            told,
            toEnd: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
            moved: Math.round(row.getBoundingClientRect().top - top),
          }),
        );
      }),
    );
  }, text);

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  const mine = page.locator('article.msg[data-seq="120"]');
  const theirs = page.locator('article.msg[data-seq="113"]');
  const editor = page.getByRole("textbox", { name: "Edit message" });
  const composer = page.locator(".v2-main .composer textarea");
  await mine.waitFor();

  await theirs.hover();
  expect((await theirs.getByRole("button", { name: "Edit" }).count()) === 0, "someone else's message offers no Edit");
  expect((await theirs.getByRole("button", { name: "Delete" }).count()) === 0, "someone else's message offers no Delete");

  await composer.fill("a draft from before");
  await mine.locator(".msg-body").hover();
  await mine.getByRole("button", { name: "Edit" }).click();
  await mine.getByRole("textbox", { name: "Edit message" }).waitFor();
  expect(
    (await editor.count()) === 1 && (await editor.inputValue()) === "@win ship it: tag v1.0.0" && (await editor.evaluate((el) => el === document.activeElement)),
    "Edit opens the message in a box in its own row, focused",
  );
  expect((await composer.inputValue()) === "a draft from before", "the composer keeps its draft while a message is edited");
  await editor.fill("@win ship it: tag v1.0.1");
  await editor.press("Enter");
  await page.waitForTimeout(200);
  expect((await mine.innerText()).includes("v1.0.1") && (await editor.count()) === 0, "Enter saves the new text in place and closes the box");
  expect((await mine.locator(".msg-edited").count()) === 1, "the message is marked edited");
  expect((await composer.inputValue()) === "a draft from before", "and the draft is still there");
  await composer.fill("");

  const chat = page.locator(".v2-main");
  const feed = page.locator(".v2-main .feed");
  const pasted = Array.from({ length: 12 }, (_, i) => `row ${i + 1} of a long paste`).join("\n");
  const wheel = async (by: number) => {
    await feed.hover();
    await page.mouse.wheel(0, by);
    await page.waitForTimeout(900);
  };
  for (const [when, up] of [
    ["at the end", 0],
    ["at the end again after reading further up", 300],
  ] as const) {
    if (up) await wheel(-up);
    await wheel(5_000);
    const long = await grown(chat, pasted);
    expect(
      long.box > 100 && long.told && Math.abs(long.toEnd) <= 1,
      `${when}, a long paste makes the writing box ${long.box} px higher and the last message stays above it (${long.toEnd} px from the end)`,
    );
    await composer.fill("");
    await page.waitForTimeout(300);
  }
  await wheel(-300);
  const above = await grown(chat, pasted);
  expect(above.box > 100 && above.toEnd > 100 && Math.abs(above.moved) <= 1, `scrolled up, the same paste moves nothing on screen (${above.moved} px, ${above.toEnd} px from the end)`);
  await composer.fill("");
  await page.waitForTimeout(300);
  await wheel(5_000);

  const before = page.locator('article.msg[data-seq="110"]');
  await before.locator(".msg-body").hover();
  await before.getByRole("button", { name: "Edit" }).click();
  await editor.fill("@atlas can someone make the feed feel lighter?");
  await editor.press("Enter");
  await editor.waitFor({ state: "detached" });

  await composer.click();
  await composer.press("ArrowUp");
  await editor.waitFor({ timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(100);
  const flashed = await mine.evaluate((el) => el.classList.contains("is-flash"));
  const up = (await editor.count()) === 1 ? await editor.inputValue() : "no editor";
  const focused = (await editor.count()) === 1 && (await editor.evaluate((el) => el === document.activeElement));
  await editor.fill("never mind").catch(() => {});
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  expect(
    up === "@win ship it: tag v1.0.1" && focused && (await editor.count()) === 0 && (await page.locator("article.msg", { hasText: "never mind" }).count()) === 0,
    "↑ in an empty composer opens your last message in its row, and Esc keeps it as it was",
  );
  expect(!flashed, "and a message that is on screen already isn't jumped to");

  await mine.locator(".msg-body").hover();
  await mine.getByRole("button", { name: "Delete" }).click();
  const leaving = mine.locator(".msg-leaving");
  await leaving.waitFor();
  await leaving.getByRole("button", { name: "Undo" }).click();
  await leaving.waitFor({ state: "detached" });
  await page.waitForTimeout(6_000);
  expect((await mine.locator(".msg-deleted").count()) === 0 && (await mine.innerText()).includes("v1.0.1"), "Undo right after Delete keeps the message, also once its time is over");
  await mine.locator(".msg-body").hover();
  await mine.getByRole("button", { name: "Delete" }).click();
  await leaving.waitFor();
  await mine.locator(".msg-deleted").waitFor({ timeout: 15_000 });
  expect((await mine.locator(".msg-deleted").count()) === 1 && !(await mine.innerText()).includes("v1.0.1"), "a deleted message reads as deleted, in place");

  await page.goto(`http://127.0.0.1:${server.port}/?shot=task-working&v2=1`);
  const panel = page.locator(".v2-rail .panel");
  const inPanel = panel.locator(".composer textarea");
  await inPanel.waitFor();
  const small = await grown(panel, "a line from the task panel, long enough for two rows");
  expect(
    small.box > 0 && small.told && Math.abs(small.toEnd) <= 1,
    `in the task panel the writing box grows by ${small.box} px and in the same frame the last message stays above it (${small.toEnd} px from the end)`,
  );
  await inPanel.press("Enter");
  const line = panel.locator("article.msg", { hasText: "a line from the task panel, long enough for two rows" }).last();
  await line.waitFor();
  await page.waitForTimeout(900);
  await line.locator(".msg-body").hover();
  await line.getByRole("button", { name: "Edit" }).click();
  const inRow = line.getByRole("textbox", { name: "Edit message" });
  await inRow.waitFor({ timeout: 5000 }).catch(() => {});
  expect(
    (await editor.count()) === 1 && (await inRow.count()) === 1 && (await inRow.inputValue()) === "a line from the task panel, long enough for two rows" && (await inPanel.inputValue()) === "",
    "Edit in the task panel opens the line in its row there, and nowhere else",
  );
  await inRow.fill("a line from the task panel, long enough for two rows, edited");
  await inRow.press("Enter");
  await page.waitForTimeout(200);
  expect((await line.innerText()).includes("edited") && (await editor.count()) === 0, "saving in the panel changes the line in place");
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
