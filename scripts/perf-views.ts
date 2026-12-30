import type { BrowserContext, Page } from "playwright-core";

export interface Place {
  button: string;
  shows: string;
}

export interface Marker {
  text: string;
  times: number;
}

export const PLACE_BUTTONS = ".v2-rail button, .spec-links button";

type OnScreen = (selector: string, marker: Marker) => boolean;

function onScreenInPage(): void {
  const onScreen: OnScreen = (selector, { text, times }) =>
    [...document.querySelectorAll<HTMLElement>(selector)].some((el) => {
      if ((el.textContent ?? "").split(text).length <= times) return false;
      if (el.closest("[data-unfinished]")) return false;
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    });
  Reflect.set(window, "__onScreen", onScreen);
}

export async function watchScreen(context: BrowserContext): Promise<void> {
  await context.addInitScript(onScreenInPage);
}

export async function onScreen(page: Page, selector: string, text: string, timeout: number): Promise<void> {
  await page.waitForFunction(
    ({ selector, text }) => (window as unknown as { __onScreen: (s: string, m: { text: string; times: number }) => boolean }).__onScreen(selector, { text, times: 1 }),
    { selector, text },
    { timeout, polling: "raf" },
  );
}

export async function openTimed(page: Page, { button, shows }: Place, marker: Marker): Promise<{ ms: number; startMs: number; endMs: number }> {
  return page.evaluate(
    async ({ button, shows, marker, buttons }) => {
      const flat = (s: string) => s.replace(/\s+/g, "");
      const pressed = [...document.querySelectorAll<HTMLElement>(buttons)].find((b) => flat(b.textContent ?? "").startsWith(flat(button)));
      if (!pressed) throw new Error(`no ${button} to press`);
      const shown = () => (window as unknown as { __onScreen: (s: string, m: typeof marker) => boolean }).__onScreen(shows, marker);
      const frame = () => new Promise((r) => requestAnimationFrame(r));
      const t0 = performance.now();
      pressed.click();
      const deadline = t0 + 15000;
      while (performance.now() < deadline) {
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        if (!shown()) continue;
        await frame();
        await frame();
        if (!shown()) continue;
        const t1 = performance.now();
        return { ms: Math.round(t1 - t0), startMs: t0, endMs: t1 };
      }
      const main = (document.querySelector<HTMLElement>(".v2-main")?.innerText ?? "").replace(/\n+/g, " / ").slice(0, 1200);
      throw new Error(`${button} opened without "${marker.text}" ${marker.times} time(s) on screen in ${shows}; the page shows: ${main}`);
    },
    { button, shows, marker, buttons: PLACE_BUTTONS },
  );
}

export async function channelSettings(page: Page, opening: boolean): Promise<number> {
  return page.evaluate(async (open) => {
    const sheet = () => document.querySelector('[role="dialog"][aria-label="Channel settings"]');
    const button = open ? document.querySelector<HTMLElement>('.v2-bar button[aria-label="Channel settings"]') : sheet()?.querySelector<HTMLElement>(".v2-sheet-close");
    if (!button) throw new Error(open ? "no Channel settings in the bar" : "no Close in channel settings");
    const t0 = performance.now();
    button.click();
    const deadline = t0 + 15000;
    while (performance.now() < deadline) {
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      if (!!sheet() === open) break;
    }
    if (performance.now() >= deadline) throw new Error(open ? "channel settings never opened" : "channel settings never closed");
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return Math.round(performance.now() - t0);
  }, opening);
}
