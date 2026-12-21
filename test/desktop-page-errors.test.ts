import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useHost } from "../desktop/src/host.ts";
import { uiCalls } from "../desktop/src/ipc/ui.ts";
import { hearPageErrors, PAGE_ERRORS_PER_WINDOW, pageErrorLog } from "../desktop/src/page-errors.ts";
import { hearUi } from "../desktop/src/ui-signals.ts";
import { fakeHost } from "./fake-host.ts";

const root = mkdtempSync(join(tmpdir(), "kiwi-page-errors-"));
afterAll(() => {
  setSystemTime();
  rmSync(root, { recursive: true, force: true });
});

let logs = "";
let clock = 0;
let calls = uiCalls();

const written = (): string => readFileSync(join(logs, "main.log"), "utf8");
const count = (text: string): number => written().split(text).length - 1;

beforeEach(() => {
  logs = mkdtempSync(join(root, "logs-"));
  useHost(fakeHost({ paths: { logs } }).host);
  clock = 10_000_000;
  const errors = pageErrorLog(() => clock);
  calls = uiCalls(errors);
  hearPageErrors(errors);
});

describe.each(["uiError", "pageError"] as const)("an error the page reports with %s", (name) => {
  const send = (message: string): void => void calls[name](message);

  test("is written to main.log as the page's, with its stack indented under it", () => {
    send("TypeError: x is undefined\n    at Root (index.js:1:2)");
    expect(written()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z page: TypeError: x is undefined\n {6}at Root \(index\.js:1:2\)\n$/);
  });

  test("is cut at 2,000 characters", () => {
    send("é".repeat(5_000));
    expect(count("é")).toBe(2_000);
  });

  test("is written once a minute however often it repeats, then the repeats are counted", () => {
    for (let i = 0; i < 500; i++) send("Error: render loop");
    expect(count("page: Error: render loop")).toBe(1);
    clock += 60_000;
    send("Error: render loop");
    expect(count("page: Error: render loop")).toBe(2);
    expect(count("page: 499 more errors weren't written")).toBe(1);
  });
});

describe("errors that differ each time", () => {
  const flood = (name: "uiError" | "pageError" = "pageError"): void => {
    for (let i = 0; i < 500; i++) void calls[name](`Error: row ${i}`);
  };

  test.each(["uiError", "pageError"] as const)("sent with %s stop at the limit until the minute is over, then the rest are counted", (name) => {
    flood(name);
    expect(count("page: Error: row ")).toBe(PAGE_ERRORS_PER_WINDOW);
    clock += 60_000;
    void calls[name]("Error: later");
    expect(count("page: Error: later")).toBe(1);
    expect(count("page: 480 more errors weren't written")).toBe(1);
  });

  test("sent while the UI boots don't keep out a page error", () => {
    flood("uiError");
    void calls.pageError("Error: one panel");
    expect(count("page: Error: one panel")).toBe(1);
  });

  test("don't keep out an error that brought the whole UI down", () => {
    flood();
    void calls.uiError("Error: the UI went down");
    void calls.uiError("Error: the UI went down");
    expect(count("page: Error: the UI went down")).toBe(1);
  });

  test("don't silence the log when the clock goes back", () => {
    flood();
    clock -= 3_600_000;
    void calls.pageError("Error: after the clock went back");
    expect(count("page: Error: after the clock went back")).toBe(1);
    expect(count("page: 480 more errors weren't written")).toBe(1);
  });
});

test("setting the computer's clock doesn't move the window", () => {
  const errors = pageErrorLog();
  errors.page("Error: render loop");
  setSystemTime(Date.now() + 3_600_000);
  errors.page("Error: render loop");
  expect(count("page: Error: render loop")).toBe(1);
});

test("a page error never reaches what rolls a UI back; a UI error does", () => {
  const heard: string[] = [];
  hearUi({ ready: () => {}, error: (message) => void heard.push(message) });
  void calls.pageError("Error: one panel");
  expect(heard).toEqual([]);
  expect(count("page: Error: one panel")).toBe(1);
  void calls.uiError("Error: the whole UI");
  expect(heard).toEqual(["Error: the whole UI"]);
});
