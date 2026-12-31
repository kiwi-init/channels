import type { BrowserContext, Page } from "playwright-core";

export interface Place {
  among?: string;
  button: string;
  shows: string;
}

export interface Marker {
  text: string;
  times: number;
}

export const PLACE_BUTTONS = ".v2-rail button, .spec-links button";

type Settled = (selector: string, marker: Marker, deadline: number) => Promise<boolean>;

function settledInPage(): void {
  const inView = (el: HTMLElement): boolean => {
    let { top, bottom, left, right } = el.getBoundingClientRect();
    if (right <= left || bottom <= top) return false;
    for (let up = el.parentElement; up; up = up.parentElement) {
      if (getComputedStyle(up).overflow === "visible") continue;
      const clip = up.getBoundingClientRect();
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    return Math.min(bottom, innerHeight) > Math.max(top, 0) && Math.min(right, innerWidth) > Math.max(left, 0);
  };
  const onScreen = (selector: string, { text, times }: Marker): boolean =>
    [...document.querySelectorAll<HTMLElement>(selector)].some(
      (el) =>
        (el.textContent ?? "").split(text).length > times &&
        !el.closest("[data-unfinished]") &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true }) &&
        inView(el),
    );
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const settled: Settled = async (selector, marker, deadline) => {
    while (performance.now() < deadline) {
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      if (!onScreen(selector, marker)) continue;
      await frame();
      await frame();
      if (onScreen(selector, marker)) return true;
    }
    return false;
  };
  Reflect.set(window, "__settled", settled);
}

export async function watchScreen(context: BrowserContext): Promise<void> {
  await context.addInitScript(settledInPage);
}

export async function onScreen(page: Page, selector: string, text: string, timeout: number): Promise<void> {
  const there = await page.evaluate(({ selector, text, timeout }) => (window as unknown as { __settled: Settled }).__settled(selector, { text, times: 1 }, performance.now() + timeout), {
    selector,
    text,
    timeout,
  });
  if (!there) throw new Error(`"${text}" was not on screen in ${selector} within ${timeout} ms`);
}

export async function openTimed(page: Page, { among = PLACE_BUTTONS, button, shows }: Place, marker: Marker): Promise<{ ms: number; startMs: number; endMs: number }> {
  return page.evaluate(
    async ({ button, shows, marker, buttons }) => {
      const flat = (s: string) => s.replace(/\s+/g, "");
      const pressed = [...document.querySelectorAll<HTMLElement>(buttons)].find((b) => flat(b.textContent ?? "").startsWith(flat(button)));
      if (!pressed) throw new Error(`no ${button} to press`);
      const t0 = performance.now();
      pressed.click();
      if (!(await (window as unknown as { __settled: Settled }).__settled(shows, marker, t0 + 15000))) {
        const main = (document.querySelector<HTMLElement>(".v2-main")?.innerText ?? "").replace(/\n+/g, " / ").slice(0, 1200);
        throw new Error(`${button} opened without "${marker.text}" ${marker.times} time(s) on screen in ${shows}; the page shows: ${main}`);
      }
      const t1 = performance.now();
      return { ms: Math.round(t1 - t0), startMs: t0, endMs: t1 };
    },
    { button, shows, marker, buttons: among },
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
