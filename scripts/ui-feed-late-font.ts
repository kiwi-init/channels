import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, webkit, type Page } from "playwright-core";
import { px, rests, topRow, wheelUp } from "./feed-place.ts";
import { serveDist } from "./serve-dist.ts";
import { pageErrors } from "./page-errors.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
if (process.argv.includes("--help")) {
  console.log(
    "usage: bun scripts/ui-feed-late-font.ts [--dist ui/dist] [--browser webkit|chromium]\n\nThe text font arrives after the feed is on screen and its lines wrap again. At the bottom the last line is still at the bottom of the view; scrolled up, the row at the top of the view is still on its pixel. When the font's files arrive one by one, a bubble of yours is fitted again for each. When the letters change and nothing tells the app, a bubble is fitted while the feed is being measured: no frame shows the conversation moved, and the browser reports no error.",
  );
  process.exit(0);
}
const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = flag("--browser") ?? "webkit";
if (engine !== "webkit" && engine !== "chromium") throw new Error(`--browser is webkit or chromium, not ${engine}`);

const FONT = "lato";
const UP = 1500;
const NARROW = { width: 480, height: 800 };
const FACES = [
  '@font-face { font-family: "Wide"; src: url("/fonts/Atkinson.woff2"); size-adjust: 120%; }',
  '@font-face { font-family: "Wider"; src: url("/fonts/Atkinson.woff2"); size-adjust: 135%; }',
  ':root { --ui: "Wide" !important; --sans: "Wide" !important; }',
  ':root.is-wider { --ui: "Wider" !important; --sans: "Wider" !important; }',
  ':root[data-font] { --ui: "Lato", "Wider" !important; --sans: "Lato", "Wider" !important; }',
].join(" ");

const server = serveDist(dist);
const browser = await (engine === "webkit" ? webkit : chromium).launch({ executablePath: engine === "chromium" ? process.env.SMOKE_CHROMIUM || undefined : undefined });
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

const font = (page: Page): Promise<{ loaded: boolean; family: string }> =>
  page.evaluate(() => {
    const text = document.querySelector<HTMLElement>(".v2-main .feed .msg-text") ?? document.body;
    return { loaded: [...document.fonts].some((face) => face.family.includes("Lato") && face.status === "loaded"), family: getComputedStyle(text).fontFamily.split(",")[0]?.trim() ?? "" };
  });

try {
  for (const mode of ["at the bottom", "scrolled up"] as const) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await pageErrors(page, (e) => fails.push(`page threw ${mode}: ${e}`));
    let arrive: () => void = () => {};
    const held = new Promise<void>((go) => {
      arrive = go;
    });
    await page.route("**/fonts/Lato-*.woff2", async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`http://127.0.0.1:${server.port}/?shot=long-feed&v2=1`);
    await page.waitForSelector(".v2-main .feed-list > [data-seq]", { timeout: 15_000 });
    await page.evaluate((name) => document.documentElement.setAttribute("data-font", name), FONT);
    const opened = await rests(page, (p) => p.pill === "");
    if (mode === "scrolled up") await wheelUp(page, UP);
    const before = await rests(page, () => true, 10_000);
    const read = await topRow(page, null);
    const early = await font(page);
    expect(
      !early.loaded && early.family.includes("Lato") && (mode === "at the bottom" ? Math.abs(before.under - opened.under) <= 2 : before.under > 300),
      `${mode}: the feed is on screen in ${early.family} while that font is still on its way (row ${read.seq} at the top, the last line ends ${px(before.under)} under the view)`,
    );
    arrive();
    const came = await page
      .waitForFunction(() => [...document.fonts].some((face) => face.family.includes("Lato") && face.status === "loaded"), undefined, { timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    await page.evaluate(() => document.fonts.ready);
    const after = await rests(page, () => true, 10_000);
    const now = await topRow(page, read.seq);
    expect(came && Math.abs(after.height - before.height) > 4, `${mode}: the font arrives and the feed's lines wrap again (its rows are ${px(after.height - before.height)} taller)`);
    if (mode === "at the bottom")
      expect(
        Math.abs(after.under - before.under) <= 2 && after.pill === "",
        `at the bottom: a late font leaves the last line at the bottom of the view (${px(after.under - before.under)} from where it was)`,
      );
    else
      expect(Math.abs(now.top - read.top) <= 2, `scrolled up: a late font leaves the row at the top of the view on its pixel (row ${read.seq} was ${px(read.top)} from the top, now ${px(now.top)})`);
    await page.close();
  }
  const fonts = async (page: Page): Promise<void> => {
    await page.route("**/?shot=long-feed&v2=1", async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace("</head>", `<style>${FACES}</style></head>`) });
    });
    await page.goto(`http://127.0.0.1:${server.port}/?shot=long-feed&v2=1`);
    await page.waitForSelector(".v2-main .feed-list > [data-seq]", { timeout: 15_000 });
    await page.evaluate(() => Promise.all(["Wide", "Wider"].flatMap((name) => ["400", "700"].map((weight) => document.fonts.load(`${weight} 16px "${name}"`)))));
    await rests(page, () => true, 10_000);
  };
  for (const mode of ["at the bottom", "scrolled up"] as const) {
    const page = await browser.newPage({ viewport: NARROW });
    await pageErrors(page, (e) => fails.push(`page threw untold, ${mode}: ${e}`));
    await fonts(page);
    if (mode === "scrolled up") await wheelUp(page, UP);
    const before = await rests(page, () => true, 10_000);
    const read = await topRow(page, null);
    const shown = await page.evaluate(
      ({ seq, bottom }) =>
        new Promise<{ off: number; bubble: number }[]>((done) => {
          const feed = document.querySelector<HTMLElement>(".v2-main .feed");
          const row = feed?.querySelector<HTMLElement>(bottom ? ".feed-list > [data-seq]:last-of-type" : `.feed-list > [data-seq="${seq}"]`);
          const own = [...document.querySelectorAll<HTMLElement>(".v2-main article.is-mine")].find((r) => r.querySelector<HTMLElement>(".msg-text")?.style.width);
          if (!feed || !row || !own) return done([]);
          const at = (): number => (bottom ? row.getBoundingClientRect().bottom - feed.getBoundingClientRect().bottom : row.getBoundingClientRect().top - feed.getBoundingClientRect().top);
          const from = at();
          const seen: { off: number; bubble: number }[] = [];
          const look = (): void => {
            seen.push({ off: at() - from, bubble: own.offsetHeight });
            if (seen.length < 12) requestAnimationFrame(() => setTimeout(look, 0));
            else done(seen);
          };
          requestAnimationFrame(() => {
            document.documentElement.classList.add("is-wider");
            setTimeout(look, 0);
          });
        }),
      { seq: read.seq, bottom: mode === "at the bottom" },
    );
    const after = await rests(page, () => true, 10_000);
    const off = Math.max(...shown.map((s) => Math.abs(s.off)));
    expect(
      shown.length === 12 && Math.abs(after.height - before.height) > 100,
      `untold, ${mode}: the letters get wider and the feed's lines wrap again (its rows are ${px(after.height - before.height)} taller)`,
    );
    expect(off <= 2, `untold, ${mode}: in each of the next 12 frames the conversation is where it was (at most ${px(off)} away)`);
    expect(new Set(shown.map((s) => s.bubble)).size === 1, `untold, ${mode}: your bubble has its final lines from the first of them (${[...new Set(shown.map((s) => px(s.bubble)))].join(", ")})`);
    await page.close();
  }
  const page = await browser.newPage({ viewport: NARROW });
  await pageErrors(page, (e) => fails.push(`page threw one by one: ${e}`));
  const files = { first: Promise.withResolvers<void>(), last: Promise.withResolvers<void>() };
  await page.route("**/fonts/Lato-*.woff2", async (route) => {
    await (route.request().url().includes("Italic") ? files.last : files.first).promise;
    await route.continue();
  });
  await fonts(page);
  const fitted = (): Promise<number> => page.evaluate(() => document.querySelectorAll(".v2-main article.is-mine .msg-text[style*='width']").length);
  const wide = await fitted();
  await page.evaluate((name) => document.documentElement.setAttribute("data-font", name), FONT);
  await rests(page, () => true, 10_000);
  const wrapped = await page.evaluate(() => {
    const own = [...document.querySelectorAll<HTMLElement>(".v2-main article.is-mine")];
    return own.find((row) => row.querySelector<HTMLElement>(".msg-text")?.style.width)?.dataset.seq ?? "";
  });
  const tall = (): Promise<number> => page.evaluate((seq) => document.querySelector<HTMLElement>(`.v2-main article[data-seq="${seq}"] .msg-text`)?.offsetHeight ?? 0, wrapped);
  const latos = (): Promise<string> =>
    page.evaluate(() =>
      [...document.fonts]
        .filter((face) => face.family.includes("Lato") && face.status === "loaded")
        .map((face) => `${face.weight} ${face.style}`)
        .sort()
        .join(", "),
    );
  const loose = await tall();
  expect(wide > 0 && (await fitted()) > 0, "one by one: a bubble of yours wraps in one font, and in the wider one that is there at once");
  files.first.resolve();
  await page.waitForFunction(() => [...document.fonts].filter((face) => face.family.includes("Lato") && face.status === "loaded").length >= 2, undefined, { timeout: 15_000 });
  await rests(page, () => true, 10_000);
  const some = { tall: await tall(), files: await latos() };
  files.last.resolve();
  await page.waitForFunction(() => [...document.fonts].some((face) => face.family.includes("Lato") && face.style === "italic" && face.status === "loaded"), undefined, { timeout: 15_000 });
  await rests(page, () => true, 10_000);
  const all = { tall: await tall(), files: await latos() };
  expect(
    wrapped !== "" && !some.files.includes("italic") && all.files.includes("italic") && all.tall < loose,
    `one by one: a bubble of yours wraps in the wider font and not in Lato, whose italic comes last (row ${wrapped || "none"}, ${loose}px then ${all.tall}px; ${some.files})`,
  );
  expect(some.tall === all.tall, `one by one: it has its final lines before the italic is there (${some.tall}px, ${all.tall}px at the end)`);
  await page.close();
} finally {
  await browser.close();
  await server.stop(true);
}
if (fails.length) {
  console.error(`\n${fails.length} failed in ${engine}: a late font moved the conversation\n${fails.map((f) => `- ${f}`).join("\n")}`);
  process.exit(1);
}
console.log(`\na late font leaves the conversation where it was, in ${engine}`);
