import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useHost } from "../desktop/src/host.ts";
import { uiCalls } from "../desktop/src/ipc/ui.ts";
import { hearPageErrors, PAGE_ERRORS_PER_WINDOW } from "../desktop/src/page-errors.ts";
import { fakeHost } from "./fake-host.ts";

const root = mkdtempSync(join(tmpdir(), "kiwi-page-errors-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { uiError } = uiCalls();
let logs = "";
let clock = 0;

const written = (): string => readFileSync(join(logs, "main.log"), "utf8");
const count = (text: string): number => written().split(text).length - 1;

beforeEach(() => {
  logs = mkdtempSync(join(root, "logs-"));
  clock = 1_000_000;
  useHost(fakeHost({ paths: { logs } }).host);
  hearPageErrors(() => clock);
});

describe("an error the page reports", () => {
  test("is written to main.log as the page's, with its stack indented under it", () => {
    void uiError("TypeError: x is undefined\n    at Root (index.js:1:2)");
    expect(written()).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z page: TypeError: x is undefined\n {6}at Root \(index\.js:1:2\)\n$/);
  });

  test("is cut at 2,000 characters", () => {
    void uiError("é".repeat(5_000));
    expect(count("é")).toBe(2_000);
  });

  test("is written once a minute however often it repeats, then the repeats are counted", () => {
    for (let i = 0; i < 500; i++) void uiError("Error: render loop");
    expect(count("page: Error: render loop")).toBe(1);
    clock += 60_000;
    void uiError("Error: render loop");
    expect(count("page: Error: render loop")).toBe(2);
    expect(count("page: 499 more errors weren't written")).toBe(1);
  });

  test("can't flood the log by changing its text each time", () => {
    for (let i = 0; i < 500; i++) void uiError(`Error: row ${i}`);
    expect(count("page: Error: row ")).toBe(PAGE_ERRORS_PER_WINDOW);
    clock += 60_000;
    void uiError("Error: later");
    expect(count("page: Error: later")).toBe(1);
  });
});
