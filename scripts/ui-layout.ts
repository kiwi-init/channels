import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};

if (args.includes("--help")) {
  console.log(`Where the parts of a screen stand, on the demo (no relay), from a wide window to a phone's width: nothing sits on
anything else in the top bar, nothing scrolls sideways, the page starts under the bar, the side panel never covers the chat in a
wide window, the composer keeps to the middle of the chat, and hiding the panel gives its room to the chat, moves nothing in the
bar, and showing it again puts everything back.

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
const CHATS = ["channel", "long-feed"];
const PAGES = ["specs", "settings", "waiting", "task-waiting", "channel-broken", "closed", "welcome"];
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
  composer: Box | null;
  sideways: number;
}

const placesOf = (page: Page): Promise<Places> =>
  page.evaluate(() => {
    const boxOf = (el: Element | null): Box | null => {
      const r = el?.getBoundingClientRect();
      if (!el || !r || r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") return null;
      return { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 24), left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    };
    return {
      bar: boxOf(document.querySelector(".v2-bar")),
      controls: [...document.querySelectorAll(".v2-bar button, .v2-bar input, .v2-bar h1")]
        .filter((el) => !el.parentElement?.closest("button, h1"))
        .map(boxOf)
        .filter((box) => box !== null),
      main: boxOf(document.querySelector(".v2-main, .v2-home")),
      panel: boxOf(document.querySelector("#v2-rail")),
      composer: boxOf(document.querySelector(".v2-main .composer")),
      sideways: document.documentElement.scrollWidth - innerWidth,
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
const moved = (before: readonly Box[], after: readonly Box[]): string[] =>
  before.flatMap((a) => {
    const b = after.find((box) => box.name === a.name);
    return !b || (near(a.left, b.left) && near(a.top, b.top)) ? [] : [`${a.name} from ${a.left} to ${b.left}`];
  });
const listed = (what: readonly string[]): string => (what.length ? `: ${what.join("; ")}` : "");

function stands(where: string, at: Places, width: number): void {
  const on = clashes(at.controls);
  expect(on.length === 0, `${where}: nothing in the top bar sits on anything else${listed(on)}`);
  const out = at.controls.filter((box) => box.left < 0 || box.right > width).map((box) => box.name);
  expect(at.sideways <= 0 && out.length === 0, `${where}: nothing scrolls sideways or leaves the window (${at.sideways}px over)${listed(out)}`);
  expect(!!at.main && !!at.bar && at.main.top >= at.bar.bottom - 1, `${where}: the page starts under the top bar (${at.main?.top} of ${at.bar?.bottom})`);
}

function chatStands(where: string, { main, panel, composer }: Places, width: number): void {
  expect(
    !!main && !!composer && composer.left >= main.left && composer.right <= main.right && near(composer.left - main.left, main.right - composer.right),
    `${where}: the composer is in the middle of the chat (${composer?.left} to ${composer?.right} in ${main?.left} to ${main?.right})`,
  );
  if (width >= BESIDE_FROM) expect(!!main && (!panel || !over(main, panel)), `${where}: the panel covers nothing of the chat (${main?.right} of ${panel?.left ?? width})`);
}

const browser = engine === "chromium" ? await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }) : await webkit.launch();

async function at(width: number, height: number): Promise<void> {
  const page = await browser.newPage({ viewport: { width, height } });
  page.setDefaultTimeout(15_000);
  await pageErrors(page, (e) => fails.push(`the page threw at ${width}: ${e}`));
  const settled = async (): Promise<Places> => {
    let last = "";
    for (let i = 0; i < 50; i++) {
      const now = await placesOf(page);
      if (JSON.stringify(now) === last) return now;
      last = JSON.stringify(now);
      await page.waitForTimeout(150);
    }
    throw new Error(`the screen never came to rest at ${width}`);
  };
  for (const shot of [...CHATS, ...PAGES]) {
    const where = `${shot} at ${width}`;
    await page.goto(`http://127.0.0.1:${server.port}/?shot=${shot}&v2=1&theme=dark`);
    await page.locator(".v2-bar").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const first = await settled();
    stands(where, first, width);
    if (!CHATS.includes(shot)) continue;
    chatStands(where, first, width);

    const toggle = page.locator('.v2-bar [aria-controls="v2-rail"]');
    await toggle.click();
    const other = await settled();
    expect(!!first.panel !== !!other.panel, `${where}: the panel's button ${first.panel ? "hides" : "shows"} it`);
    stands(`${where}, the panel ${other.panel ? "shown" : "hidden"}`, other, width);
    chatStands(`${where}, the panel ${other.panel ? "shown" : "hidden"}`, other, width);
    const shifted = moved(first.controls, other.controls);
    expect(shifted.length === 0, `${where}: that moves nothing in the top bar${listed(shifted)}`);
    if (width >= BESIDE_FROM) {
      const [shown, hidden] = first.panel ? [first, other] : [other, first];
      const gained = (hidden.main?.right ?? 0) - (shown.main?.right ?? 0);
      const room = (shown.panel?.right ?? 0) - (shown.panel?.left ?? 0);
      expect(room > 0 && gained >= room - 1, `${where}: without the panel the chat has its room (${gained} of ${room})`);
    }
    await toggle.click();
    const back = await settled();
    const parts = ({ controls, main, composer, panel }: Places): Box[] => [...controls, main, composer, panel && { ...panel, name: "the panel" }].filter((box) => box !== null);
    const off = moved(parts(first), parts(back));
    expect(!!back.panel === !!first.panel && off.length === 0, `${where}: a second click puts everything back${listed(off)}`);
  }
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
