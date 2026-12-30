#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Browser, type Locator, type Page } from "playwright-core";
import { serveDist } from "./serve-dist.ts";

const at = process.argv.indexOf("--dist");
const dist = at > 0 ? (process.argv[at + 1] ?? "ui/dist") : "ui/dist";
if (!existsSync(join(dist, "index.html"))) throw new Error(`no index.html in ${dist}: run bun run ui:build first`);
const engine = process.argv.includes("--chromium") ? "chromium" : "webkit";

const server = serveDist(dist);

const LINE = ".v2-spec-line";
const WORKERS = ["flint", "pixel", "win"];

const nameState = (page: Page, sel: string) =>
  page.evaluate((pick: string) => {
    const el = document.querySelector<HTMLElement>(pick);
    if (!el) return null;
    const style = getComputedStyle(el);
    return { text: el.textContent ?? "", opacity: style.opacity, clip: style.clipPath };
  }, sel);

const waitNamed = (page: Page, sel: string) =>
  page.waitForFunction(
    (pick: string) => {
      const el = document.querySelector<HTMLElement>(pick);
      return !!el && getComputedStyle(el).opacity === "1" && getComputedStyle(el).clipPath === "none";
    },
    sel,
    { timeout: 10_000, polling: "raf" },
  );

async function tabTo(page: Page, sel: string, scope: string, has: string): Promise<boolean> {
  await page.mouse.move(0, 0);
  const want: [string, string, string] = [sel, scope, has];
  for (let i = 0; i < 200; i++) {
    await page.keyboard.press("Tab");
    if (await page.evaluate(([s, w, h]: [string, string, string]) => (document.activeElement?.matches(s) && !!document.activeElement.closest(w)?.querySelector(h)) ?? false, want)) return true;
  }
  return false;
}

async function tabToLine(page: Page, line: Locator): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    await page.keyboard.press("Tab");
    if (await line.evaluate((el) => el === document.activeElement)) return true;
  }
  return false;
}

async function run(browser: Browser): Promise<string | null> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    const openedBy = async (key: string): Promise<string | null> => {
      await page.goto(`http://127.0.0.1:${server.port}/?shot=specs&v2=1`);
      const line = page.locator(LINE).filter({ hasText: "Drafts survive a restart" });
      await line.waitFor({ timeout: 60_000 });
      const meta = await line.locator(".v2-spec-line-meta").innerText();
      if (!WORKERS.every((name) => meta.includes(name))) return `the board doesn't name who works on the spec (got "${meta}")`;
      const inside = await page.locator(LINE).locator("button, a[href], input, select, textarea, [tabindex]").count();
      if (inside > 0) return `${inside} focusable elements sit inside the board's lines`;
      if (!(await tabToLine(page, line))) return "the Tab key never reaches the spec on the board";
      await page.keyboard.press(key);
      await page.waitForSelector(".spec-page", { timeout: 10_000 });
      return null;
    };
    const unopened = (await openedBy("Enter")) ?? (await openedBy(" "));
    if (unopened) return unopened;

    await page.goto(`http://127.0.0.1:${server.port}/?shot=specs-general&v2=1`);
    await page.waitForSelector(".spec-card-main .spec-face", { timeout: 60_000 });
    await page.waitForTimeout(600);

    const stray = await page.evaluate(() => [...document.querySelectorAll(".spec-face")].filter((f) => !f.closest(".spec-card-faces")).length);
    if (stray > 0) return `${stray} named avatars live outside the spec cards`;
    const nested = await page.locator(".spec-card-main").locator("button, a[href], input, select, textarea, [tabindex]").count();
    if (nested > 0) return `${nested} focusable elements sit inside the card buttons`;

    const cardRest = await nameState(page, ".spec-card-main .spec-face-name");
    if (!cardRest?.text.trim()) return "the card's worker avatar has no name";
    if (cardRest.opacity !== "0") return `the card's name tag is visible at rest (opacity ${cardRest.opacity})`;
    await page.locator(".spec-card-main .spec-face").first().hover();
    try {
      await waitNamed(page, ".spec-card-main .spec-face-name");
    } catch {
      const cardHover = await nameState(page, ".spec-card-main .spec-face-name");
      return `hovering a card avatar leaves its name hidden (opacity ${cardHover?.opacity}, clip ${cardHover?.clip})`;
    }
    if (!(await tabTo(page, ".spec-card-main", ".spec-card-main", ".spec-face"))) return "the Tab key never reaches a spec card";
    try {
      await waitNamed(page, ".spec-card-main:focus .spec-faces-all");
    } catch {
      const cardKeyed = await nameState(page, ".spec-card-main:focus .spec-faces-all");
      return `keyboard focus on a card leaves the names hidden (opacity ${cardKeyed?.opacity}, clip ${cardKeyed?.clip})`;
    }
    const cardNames = await nameState(page, ".spec-card-main:focus .spec-faces-all");
    if (!cardNames?.text.trim()) return "keyboard focus on a card shows no names";
    const single = await nameState(page, ".spec-card-main:focus .spec-face-name");
    if (single && single.opacity !== "0") return "keyboard focus on a card reveals the per-avatar tags, which stamp over each other";
    return null;
  } finally {
    await page.close();
  }
}

const problems: string[] = [];
const one = engine;
const browser = one === "chromium" ? await chromium.launch({ executablePath: process.env.SMOKE_CHROMIUM || undefined }) : await webkit.launch();
try {
  const bad = await run(browser);
  if (bad) problems.push(`${one}: ${bad}`);
  else console.log(`${one}: specs worker avatars name themselves on hover and keyboard focus, and the rows and cards stay one button`);
} finally {
  await browser.close();
}
server.stop(true);
if (problems.length) {
  for (const p of problems) console.error(`ui-spec-names: ${p}`);
  process.exit(1);
}
