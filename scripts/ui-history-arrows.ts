import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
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

const BACK = "Back";
const FORWARD = "Forward";
const BACK_KEY = engine === "webkit" ? "Meta+BracketLeft" : "Control+BracketLeft";

const place = (page: Page) =>
  page.evaluate(() => {
    if (document.querySelector(".v2-sheet")) return "settings";
    if (document.querySelector(".v2-home")) return "home";
    return [...document.querySelectorAll(".v2-bar :is(.v2-bar-title, .v2-crumb-title)")].map((el) => el.textContent).join("/");
  });

const feedTop = (page: Page) => page.evaluate(() => document.querySelector(".v2-main .feed")?.scrollTop ?? -1);

const row = (page: Page, name: string) => page.locator(".v2-side-row", { hasText: name }).first();
const rail = (page: Page, name: string) => page.locator(".v2-rail-row", { hasText: name }).first();

const arrows = (page: Page) =>
  page.evaluate(() => {
    const [back, forward] = [...document.querySelectorAll<HTMLButtonElement>(".top-history button")];
    return { count: document.querySelectorAll(".top-history").length, back: back ? !back.disabled : null, forward: forward ? !forward.disabled : null };
  });

const arrow = (page: Page, name: string) => page.locator(".top-history").getByRole("button", { name, exact: true });

async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(500);
}

async function open(width: number, height: number, init?: () => void): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height } });
  page.on("pageerror", (e) => fails.push(`page threw: ${e.message}`));
  if (init) await page.addInitScript(init);
  return page;
}

try {
  const page = await open(1440, 900);
  await page.goto(`http://127.0.0.1:${server.port}/?shot=specs-general&v2=1`);
  await page.locator(".top-history").first().waitFor();
  await settle(page);
  const start = await place(page);
  expect((await arrows(page)).count === 1, `a channel shows one pair of arrows (at ${start})`);
  expect(!!(await arrow(page, BACK).getAttribute("title"))?.includes("["), "Back's tooltip names its shortcut");
  expect(!!(await arrow(page, FORWARD).getAttribute("title"))?.includes("]"), "Forward's tooltip names its shortcut");

  await page.waitForFunction(() => {
    const feed = document.querySelector(".v2-main .feed");
    return !!feed && feed.scrollTop > 0 && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 2;
  });
  const end = await feedTop(page);
  await page.mouse.move(700, 400);
  await page.mouse.wheel(0, -900);
  await page.waitForFunction((from) => (document.querySelector(".v2-main .feed")?.scrollTop ?? from) < from - 400, end);
  await page.waitForTimeout(700);
  const startTop = await feedTop(page);
  expect(startTop > 0 && startTop < end - 400, `the ${start} conversation is read ${Math.round(end - startTop)}px above its end`);

  await rail(page, "maya").click();
  await settle(page);
  const maya = await place(page);

  await rail(page, "Board").click();
  await settle(page);
  const board = await place(page);
  await page.locator(".v2-main .v2-spec-line").first().click();
  await settle(page);
  const spec = await place(page);
  expect(new Set([start, maya, board, spec]).size === 4, `a chat, a person, the board and a spec are four places (${[start, maya, board, spec].join(", ")})`);

  await row(page, "Settings").click();
  await settle(page);
  expect((await place(page)) === "settings" && (await arrows(page)).count === 1, "Settings opens over them");
  expect((await arrows(page)).forward === false, "at the newest place Forward is off");

  const walk: string[] = [];
  await page.keyboard.press(BACK_KEY);
  await settle(page);
  walk.push(await place(page));
  for (let i = 0; i < 3; i++) {
    await arrow(page, BACK).click();
    await settle(page);
    walk.push(await place(page));
  }
  expect(walk.join(" > ") === `${spec} > ${board} > ${maya} > ${start}`, `Back walks Settings > ${walk.join(" > ")}`);
  const backTop = await feedTop(page);
  expect(backTop > 0 && Math.abs(backTop - startTop) <= 24, `back in ${start} the conversation is where it was (${backTop}px vs ${startTop}px)`);
  expect((await arrows(page)).forward === true, "after Back, Forward is on");

  await arrow(page, FORWARD).click();
  await settle(page);
  expect((await place(page)) === maya, "Forward goes one step ahead again");
  await page.keyboard.press(BACK_KEY);
  await settle(page);
  const byKey = await place(page);
  await arrow(page, FORWARD).click();
  await settle(page);
  await arrow(page, BACK).click();
  await settle(page);
  expect(byKey === start && (await place(page)) === start, "the keyboard's Back and the arrow land on the same place");

  await row(page, "landing").click();
  await settle(page);
  expect((await arrows(page)).forward === false, "going somewhere new after Back turns Forward off");
  await page.close();

  const fresh = await open(1440, 900);
  await fresh.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await fresh.locator(".top-history").first().waitFor();
  await settle(fresh);
  const off = await arrows(fresh);
  expect(off.back === false && off.forward === false, "a fresh window on a channel has both arrows off");
  await fresh.close();

  const empty = await open(1440, 900);
  await empty.goto(`http://127.0.0.1:${server.port}/?shot=welcome&v2=1`);
  await empty.locator(".top-history").first().waitFor();
  await settle(empty);
  expect((await place(empty)) === "home" && (await empty.locator(".v2-empty").count()) === 1, "Home with no channels shows the arrows");
  await row(empty, "Settings").click();
  await settle(empty);
  expect((await place(empty)) === "settings", "from Home with no channels, Settings opens");
  await empty.keyboard.press(BACK_KEY);
  await settle(empty);
  expect((await place(empty)) === "home" && (await empty.locator(".top-history").count()) === 1, "Back from Settings lands on Home with no channels, arrows and all");
  await arrow(empty, FORWARD).click();
  await settle(empty);
  expect((await place(empty)) === "settings", "and Forward returns to Settings");
  await empty.close();

  const modal = await open(1440, 900);
  await modal.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await modal.locator(".top-history").first().waitFor();
  await settle(modal);
  const before = await place(modal);
  await rail(modal, "jow").click();
  await modal.locator("dialog[open]").first().waitFor();
  const open1 = await arrows(modal);
  expect(open1.back === true && open1.forward === true, "with a modal open both arrows are on, Forward too with nothing ahead");
  await modal.keyboard.press(BACK_KEY);
  await settle(modal);
  expect((await modal.locator("dialog[open]").count()) === 0 && (await place(modal)) === before, "Back with a modal open closes it and stays put");
  await modal.close();

  const gone = await open(1440, 900);
  await gone.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
  await gone.locator(".top-history").first().waitFor();
  await settle(gone);
  const kept = await place(gone);
  await row(gone, "landing").click();
  await settle(gone);
  expect((await arrows(gone)).back === true, "from landing, Back is on");
  await gone.getByRole("button", { name: "Channel settings" }).first().click();
  await gone.locator(".v2-sheet").waitFor();
  await gone.locator(".v2-sheet").getByText("General", { exact: true }).first().click();
  await gone
    .locator(".v2-sheet")
    .getByText(/^(Leave this channel|Delete channel)…$/)
    .click();
  const sure = gone.locator("dialog[open]");
  await sure.waitFor();
  if (await sure.getByPlaceholder("landing").count()) await sure.getByPlaceholder("landing").fill("landing");
  await sure.getByRole("button", { name: /^(Leave|Delete channel)$/ }).click();
  await row(gone, "landing").waitFor({ state: "detached" });
  await settle(gone);
  const after = await place(gone);
  const left = await arrows(gone);
  expect(after === kept && left.back === false && left.forward === false, `with landing gone the app is at ${after}, and neither arrow leads back to it (back ${left.back}, forward ${left.forward})`);
  await gone.keyboard.press(BACK_KEY);
  await settle(gone);
  expect((await place(gone)) === kept, "nor does the shortcut");
  await gone.close();

  const sizes = [
    { width: 640, height: 480 },
    { width: 760, height: 560 },
    { width: 761, height: 560 },
    { width: 1179, height: 800 },
    { width: 1180, height: 800 },
    { width: 1440, height: 900 },
    { width: 760, height: 1000 },
  ];
  const looks: { name: string; init?: () => void; left: number }[] = [
    { name: "plain", left: 0 },
    { name: "mac", init: () => document.addEventListener("DOMContentLoaded", () => (document.documentElement.dataset["shell"] = "mac")), left: 64 + 16 },
    { name: "floating Linux", init: () => document.addEventListener("DOMContentLoaded", () => (document.documentElement.dataset["wm"] = "floating")), left: 0 },
  ];
  for (const look of looks) {
    const p = await open(1440, 900, look.init);
    for (const size of sizes) {
      await p.setViewportSize(size);
      for (const shot of ["channel", "welcome"]) {
        await p.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1`);
        await p.locator(".top-history").first().waitFor();
        await settle(p);
        const found = await p.evaluate(() => {
          const box = document.querySelector(".top-history");
          if (!box) return null;
          const r = box.getBoundingClientRect();
          const name = (el: Element) =>
            `${el.tagName.toLowerCase()}.${String(el.getAttribute("class") ?? "")
              .trim()
              .split(/\s+/)
              .join(".")}`;
          const hit = (o: DOMRect) => o.width > 0 && o.left < r.right && o.right > r.left && o.top < r.bottom && o.bottom > r.top;
          const others = [...document.querySelectorAll(".v2-bar :is(button, h1), .v2-side button, .wm-controls")].filter((el) => !box.contains(el) && hit(el.getBoundingClientRect()));
          const region = (b: Element) => {
            const c = b.getBoundingClientRect();
            for (let el = document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2); el; el = el.parentElement) {
              const v = getComputedStyle(el).getPropertyValue("-webkit-app-region").trim();
              if (v === "drag" || v === "no-drag") return v;
            }
            return "-";
          };
          const onTop = [...box.querySelectorAll("button")].every((b) => {
            const c = b.getBoundingClientRect();
            return b.contains(document.elementFromPoint(c.x + c.width / 2, c.y + c.height / 2));
          });
          return { left: r.left, top: r.top, overlaps: others.map(name), regions: [...box.querySelectorAll("button")].map(region), onTop };
        });
        const where = `${look.name} ${size.width}x${size.height} ${shot}`;
        if (!found) {
          expect(false, `${where}: no arrows`);
        } else {
          expect(
            found.overlaps.length === 0 && found.onTop && found.left >= look.left && found.top < 60 && !found.regions.includes("drag"),
            `${where}: the arrows are clear and clickable at ${Math.round(found.left)},${Math.round(found.top)}${found.overlaps.length ? `, overlapping ${found.overlaps.join(", ")}` : ""}${found.onTop ? "" : ", covered"}${found.regions.includes("drag") ? ", in a drag region" : ""}`,
          );
        }
      }
    }
    await p.close();
  }
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
