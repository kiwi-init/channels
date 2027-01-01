import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { useHost } from "../desktop/src/host.ts";
import { causedText, errorText, logMainError, logMainLine, MAIN_LOG_KEEP_BYTES } from "../desktop/src/main-log.ts";
import { fakeHost } from "./fake-host.ts";

const shaped = (message: string, stack: string | undefined, name = "Error"): Error => {
  const e = new Error(message);
  e.name = name;
  Object.defineProperty(e, "stack", { value: stack });
  return e;
};

describe("main.log error lines", () => {
  test("a stack with its own first line (Bun, V8) is written as it is", () => {
    const stack = "Error: the window's page stopped (its web content process ended)\n    at gone (page-crash.ts:22:9)";
    expect(errorText(shaped("the window's page stopped (its web content process ended)", stack))).toBe(stack);
  });

  test("a JavaScriptCore stack, frames only, gets the name and message first", () => {
    const text = errorText(shaped("the window's page stopped (its web content process ended)", "gone@index.js:6853:22\nglobal code@index.js:6861:3"));
    expect(text).toBe("Error: the window's page stopped (its web content process ended)\ngone@index.js:6853:22\nglobal code@index.js:6861:3");
  });

  test("no stack at all still names the error", () => {
    expect(errorText(shaped("the store is locked", undefined, "Refused"))).toBe("Refused: the store is locked");
  });

  test("an error with no message is its name", () => {
    expect(errorText(shaped("", "@index.js:1:1"))).toBe("Error\n@index.js:1:1");
  });

  test("anything else is its string", () => {
    expect(errorText("plain")).toBe("plain");
  });
});

test("a line goes to main.log with its time, on one line", () => {
  const logs = mkdtempSync(join(tmpdir(), "kiwi-main-log-"));
  useHost(fakeHost({ paths: { logs } }).host);
  logMainLine("the keyring hasn't answered,\n so the window waits", new Date("2026-11-10T03:00:00.000Z"));
  expect(readFileSync(join(logs, "main.log"), "utf8")).toBe("2026-11-10T03:00:00.000Z the keyring hasn't answered, so the window waits\n");
});

test("an error is written with what caused it, and a circle of causes ends", () => {
  const logs = mkdtempSync(join(tmpdir(), "kiwi-main-log-"));
  useHost(fakeHost({ paths: { logs } }).host);
  const cause = shaped("connection refused", undefined, "TypeError");
  const err = Object.assign(shaped("couldn't open the browser", undefined), { cause });
  logMainError(err);
  expect(readFileSync(join(logs, "main.log"), "utf8").slice(25)).toBe("Error: couldn't open the browser\n  caused by: TypeError: connection refused\n");
  Object.assign(cause, { cause: err });
  expect(causedText(err).split("caused by: ").length).toBe(6);
  expect(causedText(Object.assign(shaped("x", undefined), { cause: "out of disk" }))).toBe("Error: x\ncaused by: out of disk");
});

test("main.log and the one before it are for this person's account only, also when an older app made them", () => {
  const logs = mkdtempSync(join(tmpdir(), "kiwi-main-log-"));
  useHost(fakeHost({ paths: { logs } }).host);
  const file = join(logs, "main.log");
  const mode = (f: string) => statSync(f).mode & 0o777;
  logMainLine("new");
  expect(mode(file)).toBe(0o600);
  for (const name of ["main.log", "main.log.1"]) {
    writeFileSync(join(logs, name), "x".repeat(MAIN_LOG_KEEP_BYTES + 1));
    chmodSync(join(logs, name), 0o644);
  }
  logMainLine("again");
  expect([mode(file), mode(`${file}.1`)]).toEqual([0o600, 0o600]);
  chmodSync(`${file}.1`, 0o644);
  logMainLine("once more");
  expect(mode(`${file}.1`)).toBe(0o600);
});
