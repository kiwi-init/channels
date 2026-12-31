import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";

import { SETTLE_MS, UNDO_HOLD_MS } from "../ui/src/kit/hold.ts";
import { pageErrors } from "./page-errors.ts";
import { tracePage } from "./page-trace.ts";
import { serveDist } from "./serve-dist.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Presses every button that decides on a task while its review round or landing step changes (demo, no relay), and checks that a press
counts only for the round its own screen showed: right after a change it is refused and the next press counts, a second
after the change it counts at once, and an open dialog keeps the round it opened with.

  bun scripts/ui-decide-shown.ts --dist ui/dist      SMOKE_CHROMIUM=<path> to use another Chromium`);
  process.exit(0);
}

const server = serveDist(resolve(flag("--dist") ?? join(import.meta.dir, "../ui/dist")));
const browser = await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined });
const fails: string[] = [];
let passes = 0;
const expect = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (ok) passes++;
  else fails.push(what);
};

const PANE = JSON.stringify({
  kiwi: {
    root: {
      kind: "split",
      id: "split-1",
      dir: "row",
      ratio: 0.5,
      a: { kind: "leaf", id: "main", nav: null },
      b: { kind: "leaf", id: "pane-1", nav: { tab: "chat", where: { kind: "task", task: 0 } }, doc: { kind: "panel", panel: { kind: "task", task: 14 } } },
    },
    focus: "main",
  },
});

interface Screen {
  name: string;
  query: string;
  panes?: true;
  root: (page: Page) => Locator;
  ready?: (page: Page) => Promise<unknown>;
}

const button = (root: Locator, name: string) => root.getByRole("button", { name, exact: true });
const PANEL: Screen = { name: "panel", query: "shot=task-numbered&v2=1", root: (page) => page.locator(".panel") };
const DETAIL: Screen = { name: "split page", query: "shot=channel-numbered", panes: true, root: (page) => page.locator(".page.is-task") };
const NEEDS: Screen = {
  name: "Needs you",
  query: "shot=needs-numbered&v2=1",
  root: (page) => page.locator(".needs-card, .needs-item, article").filter({ hasText: "Redraw the channel icons" }).first(),
};
const PALETTE: Screen = {
  name: "palette",
  query: "shot=needs-numbered&v2=1",
  root: (page) => page.getByRole("dialog", { name: "Search" }),
  ready: (page) => page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k"),
};

const PAGES_AT_ONCE = 4;
const LOAD_MS = 15_000;
const waiting: (() => void)[] = [];
let open = 0;

async function inTurn(run: () => Promise<void>): Promise<void> {
  if (open < PAGES_AT_ONCE) open++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else open--;
  }
}

const on = (...check: Parameters<typeof onPage>): Promise<void> => inTurn(() => onPage(...check));

async function onPage(screen: Screen, run: (page: Page, root: Locator) => Promise<void>, deviceScaleFactor = 1): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, deviceScaleFactor, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(LOAD_MS);
  const trace = tracePage(page);
  await pageErrors(page, (e) => fails.push(`${screen.name}: page threw: ${e}`));
  if (screen.panes) await page.addInitScript((saved) => localStorage.setItem("mc.panes", saved), PANE);
  await page.clock.install();
  try {
    await page.goto(`http://127.0.0.1:${server.port}/?${screen.query}`);
    await page.locator("body").getByText("Redraw the channel icons").first().waitFor();
    await screen.ready?.(page);
    const root = screen.root(page);
    await root.getByText("round 1 at b81d07e55").first().waitFor();
    await page.clock.pauseAt(Date.now() + 60_000);
    await run(page, root);
  } catch (e) {
    fails.push(`${screen.name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`FAIL ${fails.at(-1)}\n    ${await trace()}`);
  } finally {
    await context.close();
  }
}

const changed = async (page: Page, root: Locator, round: number) => {
  await page.evaluate(() => window.dispatchEvent(new Event("demo:next-round")));
  await root
    .getByText(new RegExp(`round ${round} at`))
    .first()
    .waitFor();
};
const refusals = (page: Page, round: number) => page.getByText(`nothing was sent. T14 is now in round ${round} at`);
const said = (l: Locator, state: "visible" | "hidden" = "visible") =>
  l
    .first()
    .waitFor({ state, timeout: 3000 })
    .then(
      () => true,
      () => false,
    );

interface Press {
  what: string;
  target: (root: Locator, page: Page) => Locator;
  counted: (root: Locator) => Promise<boolean>;
  wait?: number;
}

const ended = (root: Locator, steps: number) =>
  root
    .locator(".tp-step.is-done, input[type=checkbox]:checked")
    .nth(steps - 1)
    .waitFor({ state: "attached", timeout: 3000 })
    .then(
      () => true,
      () => false,
    );
const PALETTE_MS = UNDO_HOLD_MS + 1000;
const approve: Press = { what: "Approve", target: (root) => button(root, "Approve").first(), counted: (root) => said(root.getByText(/round \d at/), "hidden") };
const inPanel: Press[] = [
  { what: "Approve", target: (root) => button(root, "Approve"), counted: (root) => said(button(root, "Approve"), "hidden") },
  { what: "Mark done", target: (root) => button(root, "Mark done").first(), counted: (root) => said(button(root, "Reopen")) },
  { what: "ending the landing step", target: (root) => root.getByText("Mark done", { exact: true }).nth(1), counted: (root) => ended(root, 1) },
];

const report = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) =>
        new IntersectionObserver((_, watcher) => {
          watcher.disconnect();
          done();
        }).observe(document.body),
      ),
  );
const drawn = async (page: Page) => {
  await report(page);
  await report(page);
  await page.waitForTimeout(50);
};
const nextRound = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("demo:next-round")));
const shownAgain = async (page: Page) => {
  await drawn(page);
  await page.clock.runFor(SETTLE_MS);
};

const decide = async (page: Page, root: Locator, press: Press) => {
  await press.target(root, page).click();
  if (press.wait) await page.clock.runFor(press.wait);
};

async function direct(screen: Screen, press: Press): Promise<void> {
  const at = `${screen.name}, ${press.what}`;
  await on(screen, async (page, root) => {
    await changed(page, root, 2);
    await decide(page, root, press);
    expect(await said(refusals(page, 2)), `${at}: a press right after a change is refused and says what changed`);
    expect(await press.target(root, page).isVisible(), `${at}: the refused press decided nothing`);
    if (screen === PALETTE) await shownAgain(page);
    await decide(page, root, press);
    expect(await press.counted(root), `${at}: the next press counts`);
  });
  await on(screen, async (page, root) => {
    await changed(page, root, 2);
    await page.clock.runFor(SETTLE_MS);
    await decide(page, root, press);
    expect(await press.counted(root), `${at}: a second after the change a press counts at once`);
    expect((await refusals(page, 2).count()) === 0, `${at}: and nothing is refused`);
  });
}

async function openedStep(screen: Screen): Promise<void> {
  const at = `${screen.name}, a new step`;
  await on(screen, async (page, root) => {
    const end = root.getByText("Mark done", { exact: true }).nth(1);
    const moved = page.getByText("at the step “Write the release note”");
    await page.evaluate(() => window.dispatchEvent(new Event("demo:next-step")));
    await page.clock.runFor(100);
    await end.click();
    expect(await said(moved), `${at}: ending a step that opened a moment ago is refused, and the note names the open step`);
    expect(!(await ended(root, 2)), `${at}: the refused press decided nothing`);
    await end.click();
    expect(await ended(root, 2), `${at}: the next press counts`);
  });
}

const seen = (page: Page, state: "visible" | "hidden") =>
  page.evaluate((now) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => now });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

async function twoWindows(): Promise<void> {
  const at = "two windows";
  await on(PANEL, async (page, root) => {
    await page.clock.resume();
    const other = await page.context().newPage();
    await other.goto(page.url());
    const theirs = PANEL.root(other);
    await theirs.getByText("round 1 at b81d07e55").first().waitFor();
    await page.clock.pauseAt(Date.now() + 600_000);
    await seen(page, "hidden");
    await Promise.all([changed(page, root, 2), changed(other, theirs, 2)]);
    await page.clock.runFor(SETTLE_MS);
    await button(theirs, "Approve").click();
    expect(await said(button(theirs, "Approve"), "hidden"), `${at}: the one that showed the change decides at once`);
    await seen(page, "visible");
    await button(root, "Approve").click();
    expect(await said(refusals(page, 2)), `${at}: the hidden one refuses first`);
    await button(root, "Approve").click();
    expect(await said(button(root, "Approve"), "hidden"), `${at}: and then counts`);
  });
}

async function away(screen: Screen, press: Press): Promise<void> {
  const at = `${screen.name}, back from a hidden window`;
  await on(screen, async (page, root) => {
    await seen(page, "hidden");
    await changed(page, root, 2);
    await page.clock.runFor(SETTLE_MS * 10);
    await seen(page, "visible");
    await decide(page, root, press);
    expect(await said(refusals(page, 2)), `${at}: a change made while away is not seen yet`);
    if (screen === PALETTE) await shownAgain(page);
    await decide(page, root, press);
    expect(await press.counted(root), `${at}: the next press counts`);
  });
}

async function returning(screen: Screen, press: Press, state: "visible" | "hidden"): Promise<void> {
  const at = `${screen.name}, sent back and open again in a ${state} window`;
  await on(screen, async (page, root) => {
    await seen(page, state);
    await page.evaluate(() => window.dispatchEvent(new Event("demo:sent-back")));
    await said(root.getByText(/round \d at/), "hidden");
    await page.clock.runFor(SETTLE_MS * 3);
    await changed(page, root, 2);
    if (state === "hidden") await page.clock.runFor(SETTLE_MS * 3);
    await seen(page, "visible");
    await decide(page, root, press);
    expect(await said(page.getByText(/nothing was sent\. T14 (is now in round 2|has only just appeared)/)), `${at}: the first press is refused`);
    if (screen === PALETTE) await shownAgain(page);
    await decide(page, root, press);
    expect(await press.counted(root), `${at}: the next press counts`);
  });
}

interface Box {
  what: string;
  open: (root: Locator, page: Page) => Promise<void>;
  why?: string;
  send: string;
}

const fromMenu = (item: string) => async (root: Locator, page: Page) => {
  await root.getByRole("button", { name: /^More for T14/ }).click();
  await page.clock.runFor(500);
  await page.getByRole("menuitem", { name: item }).click();
};
const fromPage = (item: string) => (root: Locator) => button(root, item).click();

const back: Box = { what: "Send back", open: fromPage("Send back"), why: "What needs to change?", send: "Send" };
const boxes = (open: typeof fromMenu | typeof fromPage): Box[] => [
  back,
  { what: "Cancel", open: open("Cancel…"), why: "Why it's cancelled", send: "Cancel task" },
  { what: "Delete", open: open("Delete…"), send: "Delete task" },
];

async function dialog(screen: Screen, box: Box): Promise<void> {
  const at = `${screen.name}, ${box.what}`;
  await on(screen, async (page, root) => {
    const why = box.why ? page.getByRole("textbox", { name: box.why }) : undefined;
    const send = button(page.locator(".task-sendback, dialog"), box.send);
    await box.open(root, page);
    await why?.fill("The outline is too thin");
    await send.waitFor();
    await changed(page, root, 2);
    await page.clock.runFor(SETTLE_MS * 3);
    await send.click();
    expect(await said(refusals(page, 2)), `${at}: an open box keeps the round it opened with, however long ago the change was`);
    if (why) expect((await why.inputValue()) === "The outline is too thin", `${at}: the typed reason stays`);
    if (!(await send.isVisible())) await box.open(root, page);
    await send.click();
    expect(await said(send, "hidden"), `${at}: the next press closes the box`);
    expect(await said(button(root, "Approve"), "hidden"), `${at}: and it counts`);
  });
}

async function searchedAway(): Promise<void> {
  const at = "palette, a search that hides the review";
  await on(PALETTE, async (page, root) => {
    const search = root.getByRole("combobox");
    await search.fill("nothing here");
    await said(root.getByText(/round \d at/), "hidden");
    await nextRound(page);
    await page.clock.runFor(SETTLE_MS * 3);
    await search.fill("");
    await approve.target(root, page).click();
    await page.clock.runFor(PALETTE_MS);
    expect(await said(page.getByText(/nothing was sent\. T14 (is now in round 2|has only just appeared)/)), `${at}: a change made meanwhile is not seen when the row is back`);
    await shownAgain(page);
    await approve.target(root, page).click();
    await page.clock.runFor(PALETTE_MS);
    expect(await approve.counted(root), `${at}: a second later a press counts`);
  });
}

async function scrolledAway(): Promise<void> {
  const at = "Needs you, scrolled away";
  await on(NEEDS, async (page, root) => {
    const press = approve.target(root, page);
    await page.setViewportSize({ width: 1440, height: 600 });
    const scroll = (top: number) =>
      press.evaluate((el, to) => {
        for (let up = el.parentElement; up; up = up.parentElement) if (up.scrollHeight > up.clientHeight && /auto|scroll/.test(getComputedStyle(up).overflowY)) return void (up.scrollTop = to);
      }, top);
    await drawn(page);
    await scroll(5000);
    await drawn(page);
    expect(await press.evaluate((el) => el.getBoundingClientRect().bottom < 0), `${at}: the card is out of sight`);
    await nextRound(page);
    await drawn(page);
    await page.clock.runFor(SETTLE_MS * 3);
    await scroll(0);
    await drawn(page);
    await press.click();
    expect(await said(refusals(page, 2)), `${at}: a change made out of sight is not seen yet`);
    await press.click();
    expect(await approve.counted(root), `${at}: the next press counts`);
  });
}

async function belowTheFold(): Promise<void> {
  const at = "Needs you, a card below the fold";
  const context = await browser.newContext({ viewport: { width: 1440, height: 600 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.install();
  try {
    await page.addInitScript(() => {
      const style = new CSSStyleSheet();
      style.replaceSync(".page-text::before { content: ''; display: block; height: 1500px }");
      document.adoptedStyleSheets = [style];
    });
    await page.goto(`http://127.0.0.1:${server.port}/?${NEEDS.query}`);
    const root = NEEDS.root(page);
    const press = button(root, "Approve");
    await root.getByText("round 1 at b81d07e55").first().waitFor();
    await drawn(page);
    await page.clock.pauseAt(Date.now() + 60_000);
    expect(await press.evaluate((el) => el.getBoundingClientRect().top > window.innerHeight), `${at}: it starts out of sight`);
    await press.scrollIntoViewIfNeeded();
    await drawn(page);
    await press.click();
    expect(await said(page.getByText("nothing was sent. T14 has only just appeared")), `${at}: a press right after it came into view is refused`);
    await press.click();
    expect(await approve.counted(root), `${at}: the next press counts`);
  } finally {
    await context.close();
  }
}

async function smallWindow(what: string, css: string): Promise<void> {
  const at = `Needs you in a small window, ${what}`;
  await on(NEEDS, async (page, root) => {
    await page.setViewportSize({ width: 900, height: 420 });
    await page.addStyleTag({ content: css });
    const foot = root.locator('.needs-foot[data-decides="14"]');
    const [whole, view] = await foot.evaluate((el) => [(el.closest(".pg-card") ?? el).getBoundingClientRect().height, window.innerHeight]);
    expect((whole ?? 0) > (view ?? 0), `${at}: the card is taller than the window`);
    await foot.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await drawn(page);
    await changed(page, root, 2);
    await drawn(page);
    await page.clock.runFor(SETTLE_MS);
    await button(root, "Approve").evaluate((el) => el instanceof HTMLElement && el.click());
    expect(await approve.counted(root), `${at}: a second after a change a press counts at once`);
    expect((await refusals(page, 2).count()) === 0, `${at}: and nothing is refused`);
  });
}

async function atTheCutoff(): Promise<void> {
  const at = "Needs you, a last row taller than its view, around the cutoff";
  await on(NEEDS, async (page, root) => {
    await page.setViewportSize({ width: 900, height: 420 });
    await page.addStyleTag({ content: ".needs-foot { padding-block: 500px !important }" });
    const foot = root.locator('.needs-foot[data-decides="14"]');
    const press = () => button(root, "Approve").evaluate((el) => el instanceof HTMLElement && el.click());
    const showing = async (past: number) => {
      const [visible, cutoff, height] = await foot.evaluate((el, more) => {
        const scrolls = (up: Element | null): Element =>
          !up ? document.documentElement : /auto|scroll/.test(getComputedStyle(up).overflowY) && up.scrollHeight > up.clientHeight ? up : scrolls(up.parentElement);
        const scroller = scrolls(el.parentElement);
        const top = scroller.getBoundingClientRect().top + scroller.clientTop;
        const wanted = 0.9 * scroller.clientHeight;
        scroller.scrollTop += el.getBoundingClientRect().top - (top + scroller.clientHeight - wanted - more);
        return [top + scroller.clientHeight - el.getBoundingClientRect().top, wanted, el.getBoundingClientRect().height];
      }, past);
      await drawn(page);
      return { past: (visible ?? 0) - (cutoff ?? 0), share: Math.abs(past / (height ?? 1)) };
    };
    const over = await showing(4);
    expect(over.past > 0 && over.past < 6 && over.share < 0.01, `${at}: it starts just over it`);
    await changed(page, root, 2);
    await page.clock.runFor(SETTLE_MS / 2);
    const under = await showing(-4);
    expect(under.past < 0 && under.past > -6, `${at}: then it is just under it`);
    await page.clock.runFor(SETTLE_MS * 3);
    await press();
    expect(await said(refusals(page, 2)), `${at}: just under it the time stops`);
    await changed(page, root, 3);
    await page.clock.runFor(SETTLE_MS * 3);
    await showing(4);
    await page.clock.runFor(SETTLE_MS);
    await press();
    expect(await approve.counted(root), `${at}: just over it the time runs`);
    expect((await refusals(page, 3).count()) === 0, `${at}: and nothing is refused`);
  });
}

async function zoomed(screen: Screen, scale: number, zoom: number): Promise<void> {
  const at = `${screen.name}, ${scale} device pixels, zoom ${zoom}`;
  await on(
    screen,
    async (page, root) => {
      await page.addStyleTag({ content: `:root { zoom: ${zoom} }` });
      await changed(page, root, 2);
      await approve.target(root, page).scrollIntoViewIfNeeded();
      await shownAgain(page);
      await approve.target(root, page).click();
      if (screen === PALETTE) await page.clock.runFor(PALETTE_MS);
      expect(await approve.counted(root), `${at}: a second after a change a press counts at once`);
      expect((await refusals(page, 2).count()) === 0, `${at}: and nothing is refused`);
    },
    scale,
  );
}

async function lateRefusal(screen: Screen, box: Box): Promise<void> {
  const at = `${screen.name}, ${box.what}, refused after the box closed`;
  await on(screen, async (page, root) => {
    const why = page.getByRole("textbox", { name: box.why });
    const send = button(page.locator(".task-sendback, dialog"), box.send);
    await page.evaluate(() => window.dispatchEvent(new Event("demo:refuse-next")));
    await box.open(root, page);
    await why.fill("The outline is too thin");
    await send.click();
    await page.clock.runFor(500);
    expect(await said(page.getByText("it was sent, but the channel refused it")), `${at}: the note says so`);
    expect(await said(why, "hidden"), `${at}: the box is closed`);
    await box.open(root, page);
    expect((await why.inputValue()) === "The outline is too thin", `${at}: the reason is there again`);
    await send.click();
    await page.clock.runFor(500);
    expect(await said(button(root, "Approve"), "hidden"), `${at}: and it counts`);
  });
}

async function boxOverStep(screen: Screen, box: Box): Promise<void> {
  const at = `${screen.name}, ${box.what}, a new step`;
  await on(screen, async (page, root) => {
    const send = button(page.locator(".task-sendback, dialog"), box.send);
    await box.open(root, page);
    if (box.why) await page.getByRole("textbox", { name: box.why }).fill("Not needed any more");
    await send.waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("demo:next-step")));
    await page.clock.runFor(SETTLE_MS * 3);
    await send.click();
    expect(await said(page.getByText("at the step “Write the release note”")), `${at}: an open box keeps the step it opened with, and the note names the open step`);
    if (!(await send.isVisible())) await box.open(root, page);
    await send.click();
    expect(await said(send, "hidden"), `${at}: the next press closes the box`);
    expect(await said(button(root, "Approve"), "hidden"), `${at}: it sends the new step and counts`);
  });
}

async function undoTime(): Promise<void> {
  const at = "palette, a change while Undo is offered";
  await on(PALETTE, async (page, root) => {
    await approve.target(root, page).click();
    await changed(page, root, 2);
    await page.clock.runFor(PALETTE_MS);
    expect(await said(refusals(page, 2)), `${at}: the approval is refused, it was for the round before`);
    await shownAgain(page);
    await approve.target(root, page).click();
    await page.clock.runFor(PALETTE_MS);
    expect(await approve.counted(root), `${at}: the next press counts`);
  });
}

try {
  await Promise.all([
    ...inPanel.map((press) => direct(PANEL, press)),
    direct(NEEDS, approve),
    direct(PALETTE, { ...approve, wait: PALETTE_MS }),
    undoTime(),
    searchedAway(),
    scrolledAway(),
    dialog(NEEDS, back),
    openedStep(PANEL),
    openedStep(DETAIL),
    twoWindows(),
  ]);
  await Promise.all([
    ...inPanel.map((press) => direct(DETAIL, press)),
    ...boxes(fromMenu).map((box) => dialog(PANEL, box)),
    ...boxes(fromPage).map((box) => dialog(DETAIL, box)),
    ...boxes(fromMenu)
      .slice(1)
      .map((box) => boxOverStep(PANEL, box)),
    ...boxes(fromPage)
      .slice(1)
      .map((box) => boxOverStep(DETAIL, box)),
    ...inPanel.slice(0, 1).flatMap((press) => [away(PANEL, press), away(DETAIL, press)]),
    away(NEEDS, approve),
    away(PALETTE, { ...approve, wait: PALETTE_MS }),
  ]);
  await Promise.all([
    ...boxes(fromMenu)
      .slice(0, 2)
      .map((box) => lateRefusal(PANEL, box)),
    ...boxes(fromPage)
      .slice(0, 2)
      .map((box) => lateRefusal(DETAIL, box)),
    lateRefusal(NEEDS, back),
  ]);
  await Promise.all([
    belowTheFold(),
    atTheCutoff(),
    smallWindow("a long card", ".pg-card { padding-top: 900px !important }"),
    smallWindow("a last row that doesn't fit", ".needs-foot { padding-block: 500px !important }"),
    ...[NEEDS, PALETTE].flatMap((screen) =>
      (
        [
          [1.1, 1],
          [1.25, 1.1],
          [1.5, 0.9],
          [1.75, 1.33],
        ] as const
      ).map(([scale, zoom]) => zoomed(screen, scale, zoom)),
    ),
  ]);
  await Promise.all(
    (["hidden", "visible"] as const).flatMap((state) => [
      ...inPanel.slice(0, 1).flatMap((press) => [returning(PANEL, press, state), returning(DETAIL, press, state)]),
      returning(NEEDS, approve, state),
      returning(PALETTE, { ...approve, wait: PALETTE_MS }, state),
    ]),
  );
} finally {
  await browser.close();
  await server.stop(true);
}
console.log(`${passes} pass, ${fails.length} fail`);
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
