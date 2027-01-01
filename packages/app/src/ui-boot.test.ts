import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { RelayError } from "@kiwi/core/client/relay-errors.ts";

import { pageDrawn, pageFailed, uiBooted, watchRejections, watchUiBoot } from "./ui-boot.ts";

const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
let sent: string[] = [];
let answer: () => Promise<void> = () => Promise.resolve();

const hear =
  (name: string) =>
  (message = ""): Promise<void> => {
    sent.push(`${name} ${message}`);
    return answer();
  };

const kiwi: Record<string, unknown> = { getSnapshot: () => null, uiError: hear("uiError"), pageError: hear("pageError"), pageDrawn: hear("pageDrawn") };
const page = Object.assign(new EventTarget(), { kiwi });

Object.defineProperty(globalThis, "window", { value: page, configurable: true, writable: true });
watchUiBoot();
watchRejections();

afterAll(() => {
  if (saved) Object.defineProperty(globalThis, "window", saved);
  else Reflect.deleteProperty(globalThis, "window");
});

beforeEach(() => {
  sent = [];
  answer = () => Promise.resolve();
});

const thrown = (error: unknown): boolean => page.dispatchEvent(Object.assign(new Event("error"), { error, message: "Uncaught" }));
const rejected = (reason: unknown): Event => {
  const e = Object.assign(new Event("unhandledrejection", { cancelable: true }), { reason });
  page.dispatchEvent(e);
  return e;
};
const failure = (message: string): Error => Object.assign(new TypeError(message), { stack: `TypeError: ${message}\n    at go (index.js:1:2)` });

test("the page says that its first screen is there, and an app that can't hear it is no error", async () => {
  answer = () => Promise.reject(new Error("the window is gone"));
  pageDrawn();
  await Bun.sleep(0);
  expect(sent).toEqual(["pageDrawn "]);
});

describe("the page reports its errors", () => {
  test("one while the UI boots is the UI's; one after it booted is the page's, with its first line sent once", () => {
    thrown(failure("early"));
    uiBooted();
    thrown(failure("late"));
    expect(sent).toEqual(["uiError TypeError: early\n    at go (index.js:1:2)", "pageError TypeError: late\n    at go (index.js:1:2)"]);
  });

  test("an unhandled rejection is reported and stays unhandled for the browser", () => {
    expect(rejected(failure("no relay")).defaultPrevented).toBe(false);
    expect(sent).toEqual(["pageError unhandled rejection: TypeError: no relay\n    at go (index.js:1:2)"]);
  });

  test("a lost sign-in is still handled and isn't reported", () => {
    let gone = 0;
    page.addEventListener("mc:sign-in-gone", () => gone++);
    const e = rejected(new Error("send failed", { cause: new RelayError(401, "signed out", "SignInRequired") }));
    expect({ gone, prevented: e.defaultPrevented, sent }).toEqual({ gone: 1, prevented: true, sent: [] });
  });

  test("a report that fails, or can't be made, raises nothing", async () => {
    const loose: unknown[] = [];
    const note = (e: unknown) => void loose.push(e);
    process.on("unhandledRejection", note);
    answer = () => Promise.reject(new Error("the app is gone"));
    thrown(failure("late"));
    answer = () => {
      throw new Error("the bridge is gone");
    };
    expect(() => pageFailed(failure("late"))).not.toThrow();
    expect(() => pageFailed(Object.create(null))).not.toThrow();
    const { pageError } = page.kiwi;
    delete page.kiwi.pageError;
    expect(() => pageFailed(failure("no such call"))).not.toThrow();
    page.kiwi.pageError = pageError;
    await new Promise((done) => setTimeout(done, 5));
    process.off("unhandledRejection", note);
    expect(loose).toEqual([]);
    expect(sent.length).toBe(2);
  });
});
