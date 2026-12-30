import type { Page } from "playwright-core";

export interface Place {
  row: string;
  shows: string;
}

export const PLACE_BUTTONS = ".v2-rail button";

export async function openTimed(page: Page, { row, shows }: Place, marker: string): Promise<{ ms: number; startMs: number; endMs: number }> {
  return page.evaluate(
    async ({ row, shows, marker, buttons }) => {
      const flat = (s: string) => s.replace(/\s+/g, "");
      const button = [...document.querySelectorAll<HTMLElement>(buttons)].find((b) => flat(b.textContent ?? "").startsWith(flat(row)));
      if (!button) throw new Error(`no ${row} in the side panel`);
      const shown = () => [...document.querySelectorAll<HTMLElement>(shows)].some((el) => el.checkVisibility() && (el.textContent ?? "").includes(marker));
      const t0 = performance.now();
      button.click();
      const deadline = t0 + 15000;
      while (performance.now() < deadline) {
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        if (shown()) break;
      }
      if (performance.now() >= deadline) {
        const main = (document.querySelector<HTMLElement>(".v2-main")?.innerText ?? "").replace(/\n+/g, " / ").slice(0, 1200);
        throw new Error(`${row} opened without "${marker}" in ${shows}; the page shows: ${main}`);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const t1 = performance.now();
      return { ms: Math.round(t1 - t0), startMs: t0, endMs: t1 };
    },
    { row, shows, marker, buttons: PLACE_BUTTONS },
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
