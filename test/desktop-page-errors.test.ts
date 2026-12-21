import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useHost } from "../desktop/src/host.ts";
import { uiCalls } from "../desktop/src/ipc/ui.ts";
import { hearPageErrors, PAGE_ERRORS_PER_WINDOW } from "../desktop/src/page-errors.ts";
import { hearUi } from "../desktop/src/ui-signals.ts";
import { fakeHost } from "./fake-host.ts";

const root = mkdtempSync(join(tmpdir(), "kiwi-page-errors-"));
afterAll(() => {
  setSystemTime();
  rmSync(root, { recursive: true, force: true });
});

const { uiError, pageError } = uiCalls();
let logs = "";
let clock = Date.now();

const written = (): string => readFileSync(join(logs, "main.log"), "utf8");
const count = (text: string): number => written().split(text).length - 1;

function freshLog(): void {
  logs = mkdtempSync(join(root, "logs-"));
  useHost(fakeHost({ paths: { logs } }).host);
}

function minuteLater(): void {
  clock += 60_000;
  setSystemTime(clock);
}

beforeEach(() => {
  freshLog();
  minuteLater();
  void pageError("Error: the test before this one is over");
  minuteLater();
  freshLog();
  hearPageErrors();
});

describe.each([
  ["uiError", uiError],
  ["pageError", pageError],
])("an error the page reports with %s", (_name, send) => {
  test("is written to main.log as the page's, with its stack indented under it", () => {
    void send("TypeError: x is undefined\n    at Root (index.js:1:2)");
    expect(written()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z page: TypeError: x is undefined\n {6}at Root \(index\.js:1:2\)\n$/);
  });

  test("is cut at 2,000 characters", () => {
    void send("é".repeat(5_000));
    expect(count("é")).toBe(2_000);
  });

  test("is written once a minute however often it repeats, then the repeats are counted", () => {
    for (let i = 0; i < 500; i++) void send("Error: render loop");
    expect(count("page: Error: render loop")).toBe(1);
    minuteLater();
    void send("Error: render loop");
    expect(count("page: Error: render loop")).toBe(2);
    expect(count("page: 499 more errors weren't written")).toBe(1);
  });

  test("can't flood the log by changing its text each time", () => {
    for (let i = 0; i < 500; i++) void send(`Error: row ${i}`);
    expect(count("page: Error: row ")).toBe(PAGE_ERRORS_PER_WINDOW);
    minuteLater();
    void send("Error: later");
    expect(count("page: Error: later")).toBe(1);
  });
});

test("a page error never reaches what rolls a UI back; a UI error does", () => {
  const heard: string[] = [];
  hearUi({ ready: () => {}, error: (message) => void heard.push(message) });
  void pageError("Error: one panel");
  expect(heard).toEqual([]);
  expect(count("page: Error: one panel")).toBe(1);
  void uiError("Error: the whole UI");
  expect(heard).toEqual(["Error: the whole UI"]);
});
