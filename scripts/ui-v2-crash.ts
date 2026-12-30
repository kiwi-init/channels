import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Breaks one part of the v2 look at a time on the demo (no relay), while it is in use, by serving the built code with a throw
behind one of its class names. Checks that typed text and the focus stay, that Try again and leaving work, that a held
change keeps its Undo, and that a broken palette stays above the sheets.

  bun scripts/ui-v2-crash.ts --dist ui/dist         SMOKE_CHROMIUM=<path> to use another Chromium
                             --shots <folder>       also write a picture of each broken part`);
  process.exit(0);
}

const dist = resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist"));
const shots = flag("--shots");
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);

const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const fails: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};
const mod = process.platform === "darwin" ? "Meta" : "Control";
const shows = (l: Locator, timeout = 3000) =>
  l
    .first()
    .waitFor({ timeout })
    .then(
      () => true,
      () => false,
    );

const until = async (ok: () => Promise<boolean>, ms = 3000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) return false;
    await Bun.sleep(20);
  }
  return true;
};

interface Part {
  name: string;
  className: string;
  dialog: boolean;
  show: (page: Page) => Promise<void>;
  draw: (page: Page) => Promise<void>;
  leave: (page: Page) => Promise<void>;
}

const draft = "still here";
const nothing = async () => {};
const press = (l: Locator) => l.first().click();
const quietly = (l: Locator) => l.first().evaluate((el) => (el instanceof HTMLElement ? el.click() : undefined));
const escape = (page: Page) => page.keyboard.press("Escape");
const openPalette = (page: Page) => page.keyboard.press(`${mod}+k`);
const openSettings = (page: Page) => press(page.locator(".v2-side").getByRole("button", { name: "Settings", exact: true }));
const openChannelSettings = (page: Page) => press(page.getByRole("button", { name: "Channel settings" }));
const section = (name: string | RegExp) => (page: Page) => press(page.locator(".v2-sheet-side").getByRole("button", { name }));
const typeInPalette = (page: Page) => page.keyboard.type("set");
const toggleRail = (page: Page) => quietly(page.locator(".v2-bar-tools button[aria-controls]"));

const parts: Part[] = [
  { name: "Settings", className: "v2-sheet-title", dialog: true, show: openSettings, draw: section("Computers"), leave: escape },
  { name: "the channel's settings", className: "v2-sheet-side", dialog: true, show: openChannelSettings, draw: section("GitHub"), leave: escape },
  {
    name: "the new channel sheet",
    className: "v2-new-foot",
    dialog: true,
    show: (page) => press(page.getByRole("button", { name: "New channel" })),
    draw: (page) => page.locator(".v2-new input").first().fill("a name"),
    leave: escape,
  },
  { name: "the palette", className: "v2-palette-search", dialog: true, show: openPalette, draw: typeInPalette, leave: escape },
  {
    name: "the sidebar",
    className: "v2-side-acts",
    dialog: false,
    show: nothing,
    draw: toggleRail,
    leave: (page) => press(page.locator(".v2-side").getByRole("button", { name: "Hide sidebar" })),
  },
  { name: "the top bar", className: "v2-bar-tools", dialog: false, show: nothing, draw: toggleRail, leave: nothing },
];

async function withFault(className: string, run: (page: Page, broken: (on: boolean) => Promise<void>) => Promise<void>): Promise<void> {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const file = Bun.file(join(dist, path === "/" || !path.includes(".") ? "index.html" : path));
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      if (!path.endsWith(".js")) return new Response(file);
      const code = (await file.text()).replace(
        new RegExp(`([\`"'])${className}\\1`, "g"),
        (word) => `(()=>{if(document.documentElement.dataset.fault)throw Error("broken on purpose");return ${word}})()`,
      );
      return new Response(code, { headers: { "content-type": "text/javascript" } });
    },
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 760 }, colorScheme: "dark" });
  page.setDefaultTimeout(5000);
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?shot=channel&v2=1`);
    await page.locator(".v2").waitFor({ timeout: 15000 });
    await page.locator(".composer textarea").first().fill(draft);
    await run(page, (on) =>
      page.evaluate((fault) => {
        if (fault) document.documentElement.dataset["fault"] = "1";
        else delete document.documentElement.dataset["fault"];
      }, on),
    );
  } catch (err) {
    fails.push(`${className}: ${String(err)}`);
  } finally {
    await page.close();
    server.stop(true);
  }
}

const alertIn = (page: Page) => page.getByRole("alert").filter({ hasText: "This view hit a problem" });
const gone = (l: Locator) => until(async () => (await l.count()) === 0);
const inComposer = (page: Page) => page.evaluate(() => !!document.activeElement?.closest(".composer"));
const inCrashed = (page: Page) => page.evaluate(() => !!document.activeElement?.closest(".v2-crashed"));

const check = ({ name, className, dialog, show, draw, leave }: Part) =>
  withFault(className, async (page, broken) => {
    const said = alertIn(page);
    const text = page.locator(".composer textarea").first();
    const part = page.locator(`.${className}`).first();
    const retry = said.getByRole("button", { name: "Try again" });
    await show(page);
    await part.waitFor();
    await broken(true);
    await draw(page);
    expect(await shows(said), `${name} breaks while in use and says so in its place`);
    expect(!(await page.locator(".crash.is-whole").isVisible()), `the app stays when ${name} breaks`);
    if (shots) await page.waitForTimeout(400);
    if (shots) await page.screenshot({ path: join(shots, `crash-${className}.png`) });
    expect((await text.inputValue()) === draft, `the text typed before stays when ${name} breaks`);
    if (dialog) expect(await until(() => inCrashed(page)), `the focus is in the message about ${name}`);
    else expect(await inComposer(page), `the focus stays in the text box when ${name} breaks`);

    await retry.click();
    expect(await shows(said.getByRole("button", { name: "Reload" })), `${name} offers Reload after the second failure in a row`);
    if (dialog) {
      await leave(page);
      expect(await gone(said), `${name} can be left`);
      await show(page);
      await retry.waitFor();
    }
    await broken(false);
    if (await retry.isVisible()) await retry.click();
    else await page.locator(".v2-side .crash-acts").waitFor();
    if (className !== "v2-side-acts") expect((await shows(part)) && (await gone(said)), `Try again brings ${name} back`);
    await leave(page);
    expect(await gone(said), `nothing is left of the message about ${name}`);
    if (dialog) await part.waitFor({ state: "detached" });
    if (className === "v2-side-acts") {
      await press(page.getByRole("button", { name: "Show sidebar" }));
      expect(await shows(part), "and the sidebar is back when it is shown again");
    }
    await text.press("End");
    await page.keyboard.type("!");
    expect((await text.inputValue()) === `${draft}!`, `the conversation works after ${name} broke`);
  });

const sheetUndo = () =>
  withFault("v2-sheet-title", async (page, broken) => {
    const sheet = page.getByRole("dialog", { name: "Settings" });
    const toast = page.locator(".toast.has-action");
    await openSettings(page);
    await section("Computers")(page);
    const forget = sheet.getByRole("button", { name: /^Forget/ });
    const undo = sheet.locator(".held-strip").getByRole("button", { name: "Undo" });
    await forget.first().waitFor();
    for (let i = (await forget.count()) - 1; i >= 0 && !(await undo.isVisible()); i--) {
      await forget.nth(i).click();
      await shows(undo, 400);
    }
    await broken(true);
    await section(/^Appearance/)(page);
    await alertIn(page).waitFor();
    expect(await shows(toast), "when Settings breaks, the Undo of a computer being forgotten moves into a message");
    await toast.getByRole("button", { name: "Undo" }).click();
    expect(await gone(toast), "and it takes the change back");
    await broken(false);
    await alertIn(page).getByRole("button", { name: "Try again" }).click();
    await section("Computers")(page);
    await page.waitForTimeout(5300);
    expect((await forget.count()) > 0 && !(await undo.isVisible()), "and the computer is still there");
  });

const settingUndo = () =>
  withFault("v2-sheet-title", async (page, broken) => {
    const toast = page.locator(".toast.has-action");
    const language = page.getByRole("dialog", { name: "Settings" }).locator("select:has(option[value='pt-BR'])");
    await openSettings(page);
    await section(/^Appearance/)(page);
    const before = await language.inputValue();
    await language.selectOption("en");
    await broken(true);
    await section("Computers")(page);
    await alertIn(page).waitFor();
    expect(await shows(toast), "when Settings breaks, the Undo of a changed language moves into a message");
    await toast.getByRole("button", { name: "Undo" }).click();
    await broken(false);
    await alertIn(page).getByRole("button", { name: "Try again" }).click();
    await section(/^Appearance/)(page);
    expect(before !== "en" && (await until(async () => (await language.inputValue()) === before)), "and it brings the language back");
  });

const paletteOnTop = () =>
  withFault("v2-palette-search", async (page, broken) => {
    const toast = page.locator(".toast.has-action");
    const box = page.getByRole("dialog", { name: "Search" });
    await openPalette(page);
    await box.locator(".v2-palette-row.is-ask .v2-palette-act").first().click();
    await broken(true);
    await typeInPalette(page);
    await alertIn(page).waitFor();
    expect(await shows(toast), "when the palette breaks, the Undo of an answer picked there moves into a message");
    await toast.getByRole("button", { name: "Undo" }).click();
    expect(await gone(toast), "and it takes the answer back");
    await escape(page);

    await openChannelSettings(page);
    const sheet = page.getByRole("dialog", { name: "Channel settings" });
    await sheet.waitFor();
    await openPalette(page);
    await alertIn(page).waitFor();
    await page.waitForTimeout(400);
    const onTop = await alertIn(page).evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    });
    expect(onTop, "a broken palette shows above the sheet it was opened over");
    await escape(page);
    expect((await gone(alertIn(page))) && (await sheet.isVisible()), "and Escape closes it and leaves the sheet");
  });

try {
  await Promise.all([...parts.map(check), sheetUndo(), settingUndo(), paletteOnTop()]);
} finally {
  await browser.close();
}

if (fails.length) {
  console.error(`\nv2 crash check failed:\n${fails.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
console.log("\nv2 crash check passed");
