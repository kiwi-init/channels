import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";
import { settleRequests, stopFetchOnLeave } from "./settle-requests.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};

if (args.includes("--help")) {
  console.log(`Where the parts of a screen stand, on the demo (no relay), from a wide window to a phone's width, with the side bar and
the side panel shown and hidden: nothing sits on anything else in the top bar, nothing scrolls sideways or is cut off, the page
starts under the bar, the bar on the left and the panel on the right cover nothing of the chat in a wide window, the composer
keeps to the middle of the chat and the messages to the composer, and hiding a side gives its room to the chat, moves nothing
that stays, and showing it again puts everything back.

  bun scripts/ui-layout.ts [--dist ui/dist] [--browser webkit|chromium]`);
  process.exit(0);
}

const dist = flag("--dist") ?? "ui/dist";
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);
const SIZES: readonly (readonly [number, number])[] = [
  [1710, 1074],
  [1280, 800],
  [900, 700],
  [420, 800],
];
const CHANNEL_BUTTONS = '.v2-bar [aria-label="Channel settings"]';
const CHATS = ["channel", "long-feed"];
const PAGES: Readonly<Record<string, readonly string[]>> = {
  specs: [".v2-specs-page .v2-spec-line", CHANNEL_BUTTONS],
  "task-waiting": [".v2-specs-page .v2-spec-line", ".v2-rail .panel .task-title", CHANNEL_BUTTONS],
  settings: ['[role="dialog"][aria-label="Settings"]', ".v2-main article.msg", CHANNEL_BUTTONS],
  waiting: [".v2-home .start-wait"],
  "channel-broken": [".v2-home .crash-title"],
  closed: [".v2-home .start-home"],
  welcome: [".v2-home .v2-empty-title"],
};
const PANEL = "Threads and agents";
const NEEDS_CHIP = "needs you";
const STAY = ["Show sidebar", "Search", "Channel settings", PANEL];
const ARROWS = ["Back", "Forward"];
const BESIDE_FROM = 1280;

interface Box {
  name: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Places {
  bar: Box | null;
  controls: Box[];
  main: Box | null;
  panel: Box | null;
  side: Box | null;
  composer: Box | null;
  faces: Box[];
  bubbles: Box[];
  scrollbar: number;
  cut: string[];
}

const placesOf = (page: Page): Promise<Places> =>
  page.evaluate(() => {
    const boxOf = (el: Element | null): Box | null => {
      const r = el?.getBoundingClientRect();
      if (!el || !r || r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") return null;
      return { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/^\d+ (?=need)/, ""), left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    const feed = document.querySelector<HTMLElement>(".v2-main .feed");
    return {
      bar: boxOf(document.querySelector(".v2-bar")),
      controls: [...document.querySelectorAll(".v2-bar button, .v2-bar input, .v2-bar h1")]
        .filter((el) => !el.parentElement?.closest("button, h1"))
        .map(boxOf)
        .filter((box) => box !== null),
      main: boxOf(document.querySelector(".v2-main, .v2-home")),
      panel: boxOf(document.querySelector("#v2-rail")),
      side: boxOf(document.querySelector(".v2-side")),
      composer: boxOf(document.querySelector(".v2-main .composer")),
      faces: [...document.querySelectorAll(".v2-main .msg:not(.is-mine) .av")].map(boxOf).filter((box) => box !== null),
      bubbles: [...document.querySelectorAll(".v2-main .msg.is-mine .msg-text")].map(boxOf).filter((box) => box !== null),
      scrollbar: feed ? feed.offsetWidth - feed.clientWidth : 0,
      cut: ["html", ".v2-bar", ".v2-workspace", ".v2-main", ".v2-home", ".v2-main .feed", ".v2-side", "#v2-rail"].flatMap((selector) => {
        const el = document.querySelector(selector);
        return el && el.scrollWidth > el.clientWidth ? [`${selector} by ${el.scrollWidth - el.clientWidth}px`] : [];
      }),
    };
  });

const server = serveDist(dist);
const fails: string[] = [];
const expect = (ok: boolean, what: string): void => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1.5;
const over = (a: Box, b: Box): boolean => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const clashes = (boxes: readonly Box[]): string[] => boxes.flatMap((a, i) => boxes.slice(i + 1).flatMap((b) => (over(a, b) ? [`${a.name} on ${b.name}`] : [])));
const edges = (box: Box): number[] => [box.left, box.top, box.right, box.bottom];
const same = (a: Box, b: Box): boolean => edges(a).every((edge, i) => near(edge, edges(b)[i] ?? Number.NaN));
const moved = (before: readonly Box[], after: readonly Box[]): string[] =>
  before.flatMap((a) => {
    const b = after.find((box) => box.name === a.name);
    return b && same(a, b) ? [] : [`${a.name} from ${edges(a).join(", ")} to ${b ? edges(b).join(", ") : "nowhere"}`];
  });
const partsOf = ({ bar, controls, main, composer, panel, side, faces, bubbles }: Places): Box[] =>
  [
    ...controls,
    ...Object.entries({ bar, main, composer, panel, side, face: faces.at(-1) ?? null, bubble: bubbles.at(-1) ?? null }).map(([name, box]) => box && { ...box, name: `the ${name}` }),
  ].filter((box) => box !== null);
const listed = (what: readonly string[]): string => (what.length ? `: ${what.join("; ")}` : "");

function stands(where: string, at: Places, width: number): void {
  const on = clashes(at.controls);
  expect(on.length === 0, `${where}: nothing in the top bar sits on anything else${listed(on)}`);
  const out = at.controls.filter((box) => box.left < 0 || box.right > width).map((box) => box.name);
  expect(at.cut.length === 0 && out.length === 0, `${where}: nothing scrolls sideways, is cut off or leaves the window${listed([...at.cut, ...out])}`);
  expect(!!at.main && !!at.bar && at.main.top >= at.bar.bottom - 1, `${where}: the page starts under the top bar (${at.main?.top} of ${at.bar?.bottom})`);
}

function chatStands(where: string, { main, panel, side, composer, faces, bubbles, scrollbar, controls }: Places, width: number): void {
  const names = controls.map((box) => box.name);
  expect(names.includes("Channel settings") && names.includes(PANEL), `${where}: the top bar has its buttons (${names.join(", ")})`);
  expect(
    !!main && !!composer && composer.left >= main.left && composer.right <= main.right && near(composer.left - main.left, main.right - composer.right),
    `${where}: the composer is in the middle of the chat (${composer?.left} to ${composer?.right} in ${main?.left} to ${main?.right})`,
  );
  const lefts = [...new Set(faces.map((box) => Math.round(box.left)))];
  const rights = [...new Set(bubbles.map((box) => Math.round(box.right)))];
  const [left = Number.NaN] = lefts;
  const [right = Number.NaN] = rights;
  expect(lefts.length === 1 && rights.length === 1, `${where}: all faces stand on one edge and all your bubbles end on one (${lefts.join(", ")}; ${rights.join(", ")})`);
  expect(
    !!composer && left >= composer.left - 1 && right <= composer.right + 1 && near(left - composer.left, composer.right - right - scrollbar),
    `${where}: the messages stand over the composer, as far in on the left as on the right (${left} to ${right} over ${composer?.left} to ${composer?.right})`,
  );
  if (width < BESIDE_FROM) return;
  expect(!!main && (!panel || !over(main, panel)), `${where}: the panel covers nothing of the chat (${main?.right} of ${panel?.left ?? width})`);
  expect(!!main && (!side || !over(main, side)), `${where}: the side bar covers nothing of the chat (${main?.left} of ${side?.right ?? 0})`);
}

const browser = engine === "chromium" ? await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }) : await webkit.launch();

function givesRoom(where: string, part: "panel" | "side", shown: Places, hidden: Places): void {
  const size = (box: Box | null): number => (box ? box.right - box.left : 0);
  const gained = size(hidden.main) - size(shown.main);
  expect(size(shown[part]) > 0 && gained >= size(shown[part]) - 10, `${where}: without the ${part === "side" ? "side bar" : "panel"} the chat has its room (${gained} of ${size(shown[part])})`);
}

function comesBack(where: string, first: Places, back: Places, width: number): void {
  const was = partsOf(first);
  const now = partsOf(back);
  const off = moved(was, now);
  const more = now.filter((box) => !ARROWS.includes(box.name) && !was.some((one) => one.name === box.name)).map((box) => `${box.name} is new`);
  expect(off.length === 0 && more.length === 0, `${where}: everything is back, with all four edges${listed([...off, ...more])}`);
  stands(where, back, width);
  chatStands(where, back, width);
}

async function at(width: number, height: number): Promise<void> {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(15_000);
  await pageErrors(page, (e) => fails.push(`the page threw at ${width}: ${e}`));
  const stopFetch = await stopFetchOnLeave(page);
  const requests = settleRequests(page, (url) => url.port === String(server.port));
  const leave = async (): Promise<void> => {
    await stopFetch();
    await requests.settled();
  };
  const settled = async (): Promise<Places> => {
    let last = "";
    for (let i = 0; i < 50; i++) {
      const moving = await page.evaluate(async () => {
        const drawn = () => new Promise((done) => requestAnimationFrame(done));
        await drawn();
        await drawn();
        return document.getAnimations().some((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().endTime) < 1_000);
      });
      const now = await placesOf(page);
      if (!moving && JSON.stringify(now) === last) return now;
      last = moving ? "" : JSON.stringify(now);
      await page.waitForTimeout(150);
    }
    throw new Error(`the screen never came to rest at ${width}`);
  };
  for (const shot of [...CHATS, ...Object.keys(PAGES)]) {
    const where = `${shot} at ${width}`;
    await leave();
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1&theme=dark`);
    await page.locator(".v2-bar").waitFor();
    for (const part of PAGES[shot] ?? [".v2-main article.msg", ".v2-main .composer", CHANNEL_BUTTONS]) await page.locator(part).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const first = await settled();
    stands(where, first, width);
    if (!CHATS.includes(shot)) continue;
    chatStands(where, first, width);

    const panel = page.locator('.v2-bar [aria-controls="v2-rail"]');
    await panel.click();
    const other = await settled();
    const how = `${where}, the panel ${other.panel ? "shown" : "hidden"}`;
    expect(!!first.panel !== !!other.panel, `${where}: the panel's button ${first.panel ? "hides" : "shows"} it`);
    stands(how, other, width);
    chatStands(how, other, width);
    const shifted = moved(
      first.controls.filter((box) => (width < BESIDE_FROM ? STAY.includes(box.name) : box.name !== NEEDS_CHIP)),
      other.controls,
    );
    expect(shifted.length === 0, `${how}: the buttons in the top bar are where they were${listed(shifted)}`);
    if (width >= BESIDE_FROM) givesRoom(where, "panel", first.panel ? first : other, first.panel ? other : first);
    await panel.click();
    comesBack(`${where}, the panel's button clicked again`, first, await settled(), width);

    if (width < BESIDE_FROM) continue;
    await page.getByRole("button", { name: "Hide sidebar" }).click();
    const bare = await settled();
    expect(!!first.side && !bare.side, `${where}: the side bar's button hides it`);
    stands(`${where}, the side bar hidden`, bare, width);
    chatStands(`${where}, the side bar hidden`, bare, width);
    givesRoom(where, "side", first, bare);
    await page.getByRole("button", { name: "Show sidebar" }).click();
    comesBack(`${where}, the side bar shown again`, first, await settled(), width);
  }
  await leave();
  await page.close();
}

try {
  await Promise.all(SIZES.map(([width, height]) => at(width, height)));
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} layout rule${fails.length === 1 ? "" : "s"} broken:\n${fails.map((f) => `  - ${f}`).join("\n")}`);
  process.exit(1);
}
