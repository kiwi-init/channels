import { describe, expect, test } from "bun:test";

import { WINDOWS_MARK } from "../desktop/src/compositor.ts";
import { notePage } from "../desktop/src/note-page.ts";
import { windowActionOf, windowUrl } from "../desktop/src/ui-command.ts";
import { withWindowBoxes } from "../desktop/src/window-frame-eb.ts";

const INDEX = '<link rel="stylesheet" href="./assets/index.css">';

describe("the window's top on Windows", () => {
  test("gains the maximize, minimize and system menu styles and keeps the rest", () => {
    expect(withWindowBoxes(0x06c40000n)).toBe(0x06cf0000n);
  });

  test("a warning page draws its own buttons, each with an address the app answers", () => {
    const page = notePage(INDEX, "alert", "<h1>Problem</h1>", "win32");
    const links = [...page.matchAll(/<button type="button" class="wm-\w+" data-window="([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(links.map(windowActionOf)).toEqual(["minimize", "maximize", "close"]);
    expect(page).not.toContain("<script");
  });

  test("a warning page has no such buttons elsewhere", () => {
    for (const platform of ["darwin", "linux"] as const) expect(notePage(INDEX, "alert", "<h1>Problem</h1>", platform)).not.toContain("kiwi-window-");
  });

  test("every window button's address is one the app answers", () => {
    for (const action of ["minimize", "maximize", "close", "fullscreen"] as const) expect(windowActionOf(windowUrl(action))).toBe(action);
  });

  test("no other address moves the window", () => {
    for (const url of [null, "", "views://internal/kiwi-window-", "views://internal/kiwi-window-quit", "https://example.com/kiwi-window-close"]) expect(windowActionOf(url)).toBeNull();
  });

  test("a click on a warning page's button asks once, however many times the mark ran", () => {
    const clicks: ((e: object) => void)[] = [];
    const went: string[] = [];
    const document = { documentElement: { dataset: {} }, addEventListener: (_: string, cb: (e: object) => void) => clicks.push(cb) };
    const world = {};
    for (let i = 0; i < 3; i++) new Function("document", "location", "globalThis", WINDOWS_MARK)(document, { assign: (to: string) => went.push(to) }, world);
    const button = { dataset: { window: windowUrl("maximize") } };
    for (const click of clicks) click({ target: { closest: () => button } });
    for (const click of clicks) click({ target: { closest: () => null } });
    expect(went).toEqual([windowUrl("maximize")]);
  });

  test("the mark that shows the buttons waits for a page that has no root element yet", () => {
    const run = (document: object, observer: unknown): void => void new Function("document", "MutationObserver", WINDOWS_MARK)(document, observer);
    const page: { documentElement: { dataset: Record<string, string> } | null; addEventListener(): void } = { documentElement: null, addEventListener: () => {} };
    let changed: (() => void) | null = null;
    let watching = false;
    class Observer {
      constructor(cb: (records: unknown[], self: Observer) => void) {
        changed = () => cb([], this);
      }
      observe(): void {
        watching = true;
      }
      disconnect(): void {
        watching = false;
      }
    }
    run(page, Observer);
    expect(watching).toBe(true);
    page.documentElement = { dataset: {} };
    (changed as (() => void) | null)?.();
    expect(page.documentElement.dataset).toEqual({ wm: "floating", os: "windows" });
    expect(watching).toBe(false);
  });
});
