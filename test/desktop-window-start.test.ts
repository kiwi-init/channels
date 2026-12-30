import { expect, test } from "bun:test";

import { MAX_PENDING_LINKS } from "../desktop/src/deep-links.ts";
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
    reload: () => void seen.push("reload"),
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

test("the launch link and links received while the app starts are delivered in order without showing the new window", () => {
  const h = harness();
  h.start.open("kiwi://join/b");
  h.start.open("kiwi://join/c");
  h.finish("kiwi://join/a");
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "link kiwi://join/b", "link kiwi://join/c"]);
});

test("a burst of links during startup keeps the latest links", () => {
  const h = harness();
  const links = Array.from({ length: MAX_PENDING_LINKS + 1 }, (_, i) => `kiwi://join/${i}`);
  for (const link of links) h.start.open(link);
  h.finish();
  expect(h.seen).toEqual(["create", ...links.slice(1).map((link) => `link ${link}`)]);
});

test("after startup a link shows a live window or creates a replacement for a destroyed one", () => {
  const h = harness();
  h.finish();
  h.start.open("kiwi://join/a");
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "show"]);
  h.at.alive = false;
  h.start.open("kiwi://join/b");
  expect(h.seen).toEqual(["create", "link kiwi://join/a", "show", "link kiwi://join/b", "create"]);
});

test("while the window waits for the keyring a second launch shows it, and start-up loads the app into that window", () => {
  const h = harness();
  h.at.alive = true;
  h.start.open();
  h.start.open("kiwi://join/a");
  expect(h.seen).toEqual(["show", "show"]);
  h.finish();
  expect(h.seen).toEqual(["show", "show", "reload", "link kiwi://join/a"]);
});
