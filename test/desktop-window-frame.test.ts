import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { notePage, windowActionOf } from "../desktop/src/note-page.ts";
import { withWindowBoxes } from "../desktop/src/window-frame-eb.ts";

const INDEX = '<link rel="stylesheet" href="./assets/index.css">';
const source = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

describe("the window's top on Windows", () => {
  test("gains the maximize, minimize and system menu styles and keeps the rest", () => {
    expect(withWindowBoxes(0x06c40000n)).toBe(0x06cf0000n);
  });

  test("a warning page draws its own buttons, each a link the app answers", () => {
    const page = notePage(INDEX, "alert", "<h1>Problem</h1>", "win32");
    const links = [...page.matchAll(/<a class="wm-\w+" href="([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(links.map(windowActionOf)).toEqual(["minimize", "maximize", "close"]);
    expect(page).not.toContain("<script");
  });

  test("a warning page has no such buttons elsewhere", () => {
    for (const platform of ["darwin", "linux"] as const) expect(notePage(INDEX, "alert", "<h1>Problem</h1>", platform)).not.toContain("kiwi-window-");
  });

  test("no other address moves the window", () => {
    for (const url of [null, "", "views://internal/kiwi-window-", "views://internal/kiwi-window-quit", "https://example.com/kiwi-window-close"]) expect(windowActionOf(url)).toBeNull();
  });

  test("an older interface still finds the mark that shows its buttons", () => {
    expect(source("desktop/src/frost-eb.ts")).toContain('dataset.wm = "floating";\\ndocument.documentElement.dataset.os = "windows"');
  });
});
