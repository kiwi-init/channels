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
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch();
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

type Focus = { composer: boolean; value: string; caret: number | null; tag: string; label: string };
const focus = (page: Page): Promise<Focus> =>
  page.evaluate(() => {
    const el = document.activeElement;
    const area = el instanceof HTMLTextAreaElement ? el : null;
    return {
      composer: !!area && area.getAttribute("aria-label") === "Message" && !!area.closest(".v2-main"),
      value: area?.value ?? "",
      caret: area && area.selectionStart === area.selectionEnd ? area.selectionStart : null,
      tag: el?.tagName ?? "",
      label: el?.getAttribute("aria-label") ?? el?.textContent?.trim().slice(0, 30) ?? "",
    };
  });
const here = (page: Page) => page.locator(".v2-bar .v2-crumb-title").innerText();
const row = (page: Page, name: string) => page.locator(".v2-rail-row.is-plain, .v2-agent-open", { hasText: new RegExp(`(^|[A-Z])${name}`) }).first();
const tile = (page: Page, name: string) => page.locator(".v2-side-item > .v2-side-row", { hasText: name });
const inReplies = (page: Page) => page.evaluate(() => document.activeElement instanceof HTMLTextAreaElement && !!document.activeElement.closest(".panel"));
const replies = async (page: Page, open: (page: Page) => Promise<void>) => {
  await page.goto(`http://127.0.0.1:${server.port}/?shot=own-bubbles&v2=1`);
  await page.locator(".v2-main .msg-thread").first().waitFor();
  await open(page);
  await page.locator(".panel .composer textarea").waitFor();
  await settle(page);
};
const settle = (page: Page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
  await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await row(page, "cobalt").waitFor();

  await row(page, "cobalt").click();
  await settle(page);
  let now = await focus(page);
  expect(now.composer, `agent to agent: clicking cobalt focuses its composer (focus on ${now.tag} ${now.label})`);
  await page.keyboard.type("cobalt first");
  await row(page, "atlas").click();
  await settle(page);
  now = await focus(page);
  expect(now.composer && now.value === "", "agent to agent: the orchestrator's composer takes focus, empty, without cobalt's text");
  await page.keyboard.type("atlas words");
  await row(page, "cobalt").click();
  await settle(page);
  now = await focus(page);
  expect(now.composer && now.value === "cobalt first", "back in cobalt, its restored draft is there");
  expect(now.caret === "cobalt first".length, `with the caret at its end, not selected (caret ${now.caret})`);
  await page.keyboard.type("!");
  expect((await focus(page)).value === "cobalt first!", "and typing at once adds to the end of cobalt's draft");

  await row(page, "maya").click();
  await settle(page);
  now = await focus(page);
  expect(now.composer && now.value === "", "agent to person: maya's composer takes focus");
  await page.keyboard.type("to maya");
  await row(page, "atlas").click();
  await settle(page);
  expect((await focus(page)).value === "atlas words", "each destination kept its own text: atlas");
  await row(page, "maya").click();
  await settle(page);
  expect((await focus(page)).value === "to maya", "and maya");

  await tile(page, "interlinked").click();
  await settle(page);
  now = await focus(page);
  expect(now.composer, `a channel switch from the sidebar focuses the writable conversation it opens (focus on ${now.tag} ${now.label})`);
  await page.keyboard.type("in interlinked");
  await tile(page, "kiwi").click();
  await settle(page);
  now = await focus(page);
  expect(now.composer && !now.value.includes("in interlinked"), "switching back focuses kiwi's composer, without interlinked's text");
  await tile(page, "interlinked").click();
  await settle(page);
  expect((await focus(page)).value === "in interlinked", "and interlinked kept what was typed there");
  await tile(page, "kiwi").click();
  await settle(page);

  await row(page, "atlas").focus();
  await page.keyboard.press("Enter");
  await settle(page);
  expect((await focus(page)).composer && (await here(page)) === "atlas", "Enter on a sidebar row opens it and focuses its composer");
  await row(page, "cobalt").focus();
  await page.keyboard.press(" ");
  await settle(page);
  expect((await focus(page)).composer && (await here(page)) === "cobalt", "so does Space");
  await row(page, "atlas").focus();
  await page.keyboard.press("Tab");
  await settle(page);
  now = await focus(page);
  expect(!now.composer && (await here(page)) === "cobalt", `Tab only moves along the sidebar: nothing opens and the composer stays unfocused (focus on ${now.tag} ${now.label})`);

  await page.locator(".v2-side-head").click();
  await page.locator(".v2-index-row", { hasText: "interlinked" }).click();
  await page.locator(".v2-main .composer textarea").waitFor();
  await settle(page);
  now = await focus(page);
  expect(now.composer && now.value === "in interlinked", `a channel opened from the list of all channels focuses its composer (focus on ${now.tag} ${now.label})`);
  await page.close();

  const byPalette = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(byPalette, (e) => fails.push(`page threw: ${e}`));
  await byPalette.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await row(byPalette, "cobalt").waitFor();
  const search = byPalette
    .locator(".v2-side")
    .getByRole("button", { name: /^Search/ })
    .first();
  for (const [query, title] of [
    ["cobalt", "cobalt"],
    ["interlinked", "quill"],
  ] as const) {
    await search.focus();
    await byPalette.keyboard.press("Enter");
    await byPalette.locator(".v2-scrim.is-palette").waitFor();
    await byPalette.keyboard.type(query);
    await byPalette
      .getByRole("option", { name: new RegExp(query) })
      .first()
      .waitFor();
    await byPalette.keyboard.press("Enter");
    await byPalette.locator(".v2-scrim.is-palette").waitFor({ state: "detached" });
    await byPalette.locator(".v2-main .composer textarea").waitFor();
    await settle(byPalette);
    now = await focus(byPalette);
    expect(
      now.composer && (await here(byPalette)) === title,
      `${query} chosen in the palette, opened with Enter on Search: its composer takes focus (${await here(byPalette)}, focus on ${now.tag} ${now.label})`,
    );
  }
  await byPalette.close();

  const offline = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(offline, (e) => fails.push(`page threw: ${e}`));
  await offline.goto(`http://127.0.0.1:${server.port}/?shot=lead-off&v2=1`);
  await row(offline, "maya").waitFor();
  await row(offline, "maya").click();
  await settle(offline);
  await offline.locator(".v2-bar .v2-lead button").first().click();
  await offline.locator(".v2-lead-msg").click();
  await settle(offline);
  now = await focus(offline);
  expect(
    now.composer && (await here(offline)) === "atlas",
    `Message on the offline orchestrator's chip, from maya: its composer takes focus (${await here(offline)}, focus on ${now.tag} ${now.label})`,
  );
  await offline.close();

  const live = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(live, (e) => fails.push(`page threw: ${e}`));
  await live.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await row(live, "atlas").waitFor();
  await row(live, "atlas").click();
  await settle(live);
  expect((await focus(live)).composer, "opening atlas focuses its composer");
  await live.keyboard.type("ping from the check");
  await live.evaluate(() => {
    const seen = { n: 0 };
    Object.assign(window, { seen });
    new MutationObserver((list) => (seen.n += list.length)).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  });
  await live.keyboard.press("Enter");
  await live.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
  await live.waitForTimeout(1500);
  const changes = await live.evaluate(() => ("seen" in window && typeof window.seen === "object" && window.seen && "n" in window.seen ? Number(window.seen.n) : 0));
  now = await focus(live);
  expect(changes > 0 && (await live.locator(".msg-body", { hasText: "ping from the check" }).count()) > 0, `the sent message arrived and the feed re-rendered (${changes} changes)`);
  expect(!now.composer, `the arrival and its update didn't pull focus back into the composer (focus on ${now.tag} ${now.label})`);
  await row(live, "atlas").click();
  await settle(live);
  await live.keyboard.type("a draft");
  await live.keyboard.press("Control+f");
  await live.locator(".v2-find input").waitFor();
  await live.waitForTimeout(1200);
  now = await focus(live);
  expect(now.tag === "INPUT" && !now.composer, `with search open, draft sync and re-renders leave focus in search (focus on ${now.tag} ${now.label})`);
  await live.close();

  const reader = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(reader, (e) => fails.push(`page threw: ${e}`));
  await reader.goto(`http://127.0.0.1:${server.port}/?shot=task-quote-read-only&v2=1`);
  await reader.locator(".v2-rail .panel").waitFor();
  await reader.keyboard.press("Escape");
  await row(reader, "cobalt").waitFor();
  await row(reader, "cobalt").click();
  await settle(reader);
  now = await focus(reader);
  expect(!now.composer, `a member who can only read: opening cobalt doesn't focus its composer (focus on ${now.tag} ${now.label})`);
  await row(reader, "maya").click();
  await settle(reader);
  now = await focus(reader);
  expect(!now.composer, `nor opening a DM (focus on ${now.tag} ${now.label})`);
  await tile(reader, "interlinked").click();
  await settle(reader);
  expect((await focus(reader)).composer, "interlinked, where they can post, still does");
  await tile(reader, "kiwi").click();
  await settle(reader);
  now = await focus(reader);
  expect(!now.composer, `and switching back into the channel they only read doesn't (focus on ${now.tag} ${now.label})`);
  await reader.close();

  const slow = async (what: string, between: (page: Page) => Promise<void>, focused: boolean, check?: (page: Page) => Promise<void>) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await pageErrors(page, (e) => fails.push(`page threw: ${e}`));
    await page.goto(`http://127.0.0.1:${server.port}/?shot=slow-open&v2=1`);
    await tile(page, "interlinked").waitFor();
    await settle(page);
    await tile(page, "interlinked").click();
    await page.waitForTimeout(150);
    const early = await page.locator(".v2-main textarea").count();
    await between(page);
    await page.locator(".v2-main textarea").first().waitFor();
    await settle(page);
    await page.waitForTimeout(200);
    const at = await focus(page);
    expect(early === 0, `slow open, ${what}: interlinked's composer isn't there yet right after the click`);
    expect(at.composer === focused, `slow open, ${what}: ${focused ? "the composer takes focus once it's ready" : "focus stays where the person put it"} (focus on ${at.tag} ${at.label})`);
    await check?.(page);
    await page.close();
  };
  await slow("nothing in between", async () => {}, true);
  await slow(
    "a dialog opened while it loads",
    async (page) => {
      await page.keyboard.press("Control+k");
      await page.locator(".v2-scrim.is-palette").waitFor();
    },
    false,
    async (page) =>
      expect(
        (await page.locator(".v2-scrim.is-palette").count()) > 0 && (await page.evaluate(() => !!document.activeElement?.closest(".v2-scrim.is-palette"))),
        "slow open: the dialog stays open with focus inside it",
      ),
  );
  await slow(
    "another control focused while it loads",
    async (page) => {
      await page.evaluate(() => document.querySelector<HTMLElement>(".v2-side-foot .v2-side-row")?.focus());
    },
    false,
    async (page) => expect(await page.evaluate(() => !!document.activeElement?.closest(".v2-side-foot")), "slow open: the focused control keeps focus"),
  );
  await slow(
    "Tab pressed while it loads",
    async (page) => {
      await page.keyboard.press("Tab");
    },
    false,
  );

  const mouse = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await pageErrors(mouse, (e) => fails.push(`page threw: ${e}`));
  await replies(mouse, async (p) => p.locator(".v2-main .msg-thread").first().click());
  expect(await inReplies(mouse), "with a mouse, opening the replies of a message puts the cursor in the reply panel's box");
  await mouse.close();

  const touch = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  const tap = await touch.newPage();
  await pageErrors(tap, (e) => fails.push(`page threw: ${e}`));
  await tap.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await row(tap, "cobalt").waitFor();
  expect(await tap.evaluate(() => matchMedia("(pointer: coarse)").matches), "the touch page reports a coarse pointer");
  await row(tap, "cobalt").tap();
  await settle(tap);
  now = await focus(tap);
  expect((await here(tap)) === "cobalt" && now.tag !== "TEXTAREA", `with a coarse pointer, opening cobalt opens no keyboard: the composer isn't focused (focus on ${now.tag} ${now.label})`);
  await tile(tap, "interlinked").tap();
  await settle(tap);
  expect((await focus(tap)).tag !== "TEXTAREA", "nor does a channel switch");
  await replies(tap, async (p) => p.locator(".v2-main .msg-thread").first().tap());
  now = await focus(tap);
  expect(now.tag !== "TEXTAREA", `nor does opening the replies of a message (focus on ${now.tag} ${now.label})`);
  await tap.locator(".panel .thread-root .msg-body").click({ button: "right" });
  await tap.getByRole("menuitem", { name: "Reply", exact: true }).tap();
  await tap.locator(".panel .compose-reply").waitFor();
  await settle(tap);
  expect(await inReplies(tap), "with a coarse pointer, Reply on a message there puts the cursor in the reply panel's box");
  await tap.locator(".panel-head").getByRole("button", { name: "Close", exact: true }).tap();
  await tap.locator(".panel").waitFor({ state: "detached" });
  await tap.locator(".v2-main .msg-thread").first().tap();
  await tap.locator(".panel .compose-reply").waitFor();
  await settle(tap);
  now = await focus(tap);
  expect(now.tag !== "TEXTAREA", `opening those replies again, with the reply still waiting there, doesn't (focus on ${now.tag} ${now.label})`);
  await tap.locator(".panel .thread-root .msg-body").click({ button: "right" });
  await tap.getByRole("menuitem", { name: "Reply", exact: true }).tap();
  await settle(tap);
  expect(await inReplies(tap), "and choosing Reply again does");
  await touch.close();
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
