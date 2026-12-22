import { expect, test } from "bun:test";

import { windowStart } from "../desktop/src/window-start.ts";

function harness() {
  const seen: string[] = [];
  const at = { hostReady: false, alive: false };
  const start = windowStart({
    alive: () => at.alive,
    create: () => {
      seen.push(at.hostReady ? "create" : "create before the host is set up");
      at.alive = true;
    },
    show: () => void seen.push("show"),
    openLink: (url) => void seen.push(at.hostReady ? `link ${url}` : `link ${url} before the host is set up`),
  });
  const finish = (link?: string): void => {
    at.hostReady = true;
    start.started(link);
  };
  return { seen, at, start, finish };
}

test("activating the app while it starts makes no window early, and start-up makes the only one", () => {
  const h = harness();
  h.start.open();
  expect(h.seen).toEqual([]);
  h.finish();
  expect(h.seen).toEqual(["create"]);
});

test("a second launch with a link while the app starts opens that link once, after the window is made", () => {
  const h = harness();
  h.start.open("kiwi://join/a");
  expect(h.seen).toEqual([]);
  h.finish();
  expect(h.seen).toEqual(["create", "link kiwi://join/a"]);
  h.start.open();
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "show"]);
});

test("two second launches while the app starts still make one window", () => {
  const h = harness();
  h.start.open();
  h.start.open();
  h.finish();
  expect(h.seen).toEqual(["create"]);
});

test("links that arrive while the app starts come after the one it was launched with, so the newest is the one left for the page", () => {
  const h = harness();
  h.start.open("kiwi://join/b");
  h.start.open("kiwi://join/c");
  h.finish("kiwi://join/a");
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "link kiwi://join/b", "link kiwi://join/c"]);
});

test("after start-up a second launch shows the window there is, and activating makes a new one when it was destroyed", () => {
  const h = harness();
  h.finish();
  h.start.open("kiwi://join/a");
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "show"]);
  h.at.alive = false;
  h.start.open();
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "show", "create"]);
});
