import { join, resolve } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";

import { UNDO_HOLD_MS } from "../ui/src/kit/hold.ts";
import { SETTLE_MS } from "../ui/src/tasks/settled.ts";
import { pageErrors } from "./page-errors.ts";
import { serveDist } from "./serve-dist.ts";

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

if (process.argv.includes("--help")) {
  console.log(`Presses every button that decides on a task while its review round changes (demo, no relay), and checks that a press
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

async function on(screen: Screen, run: (page: Page, root: Locator) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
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
    console.log(`FAIL ${fails.at(-1)}`);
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
const refusals = (page: Page, round: number) => page.getByText(`T14 is with pixel now, with round ${round} open at`);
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

const PALETTE_MS = UNDO_HOLD_MS + 1000;
const approve: Press = { what: "Approve", target: (root) => button(root, "Approve").first(), counted: (root) => said(root.getByText(/round \d at/), "hidden") };
const inPanel: Press[] = [
  { what: "Approve", target: (root) => button(root, "Approve"), counted: (root) => said(button(root, "Approve"), "hidden") },
  { what: "Mark done", target: (root) => button(root, "Mark done").first(), counted: (root) => said(button(root, "Reopen")) },
  { what: "ending the landing step", target: (root) => root.getByText("Mark done", { exact: true }).nth(1), counted: (root) => said(root.getByText("Mark done", { exact: true }).nth(1), "hidden") },
];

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

async function undoTime(): Promise<void> {
  const at = "palette, a change while Undo is offered";
  await on(PALETTE, async (page, root) => {
    await approve.target(root, page).click();
    await changed(page, root, 2);
    await page.clock.runFor(PALETTE_MS);
    expect(await said(refusals(page, 2)), `${at}: the approval is refused, it was for the round before`);
    await approve.target(root, page).click();
    await page.clock.runFor(PALETTE_MS);
    expect(await approve.counted(root), `${at}: the next press counts`);
  });
}

try {
  await Promise.all([...inPanel.map((press) => direct(PANEL, press)), direct(NEEDS, approve), direct(PALETTE, { ...approve, wait: PALETTE_MS }), undoTime(), dialog(NEEDS, back)]);
  await Promise.all([...inPanel.map((press) => direct(DETAIL, press)), ...boxes(fromMenu).map((box) => dialog(PANEL, box)), ...boxes(fromPage).map((box) => dialog(DETAIL, box))]);
} finally {
  await browser.close();
  await server.stop(true);
}
console.log(`${passes} pass, ${fails.length} fail`);
if (fails.length) {
  console.error(fails.join("\n"));
  process.exit(1);
}
