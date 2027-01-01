import { expect, test } from "bun:test";

import { describeWindow, shownWindow, whyUnseen, type TopWindow } from "../scripts/shown-window.ts";

const screen = { left: 0, top: 0, right: 1920, bottom: 1040 };
const open: TopWindow = { pid: 7, title: "Channels", visible: true, minimized: false, cloaked: false, box: { left: 100, top: 100, right: 1300, bottom: 900 }, screen };

test("an open window counts as shown, also when it is a little larger than a small screen", () => {
  expect(whyUnseen(open)).toBeNull();
  expect(whyUnseen({ ...open, box: { left: -88, top: -16, right: 1112, bottom: 784 }, screen: { left: 0, top: 0, right: 1024, bottom: 728 } })).toBeNull();
});

test("a window a person can't see says why", () => {
  expect(whyUnseen({ ...open, visible: false })).toBe("hidden");
  expect(whyUnseen({ ...open, minimized: true })).toBe("minimized");
  expect(whyUnseen({ ...open, cloaked: true })).toBe("cloaked by Windows");
  expect(whyUnseen({ ...open, box: { left: 0, top: 0, right: 0, bottom: 0 } })).toBe("only 0x0");
  expect(whyUnseen({ ...open, screen: null })).toBe("mostly off the screen");
  expect(whyUnseen({ ...open, box: { left: 1800, top: 100, right: 3000, bottom: 900 } })).toBe("mostly off the screen");
});

test("only the app's own titled window counts, and each one is described for the log", () => {
  const ime = { ...open, title: "Default IME" };
  const hidden = { ...open, visible: false };
  expect(shownWindow([ime, hidden], "Channels")).toBeNull();
  expect(shownWindow([ime, hidden, open], "Channels")).toBe(open);
  expect(describeWindow(hidden)).toBe("'Channels' pid 7 at 100,100 1200x800: hidden");
});

test("the window counts whatever page it shows, with or without unread messages", () => {
  for (const title of ["Channels", "garden · Channels", "(3) Channels", "(3) # releases · kiwi · Channels"]) {
    const window = { ...open, title };
    expect(shownWindow([window], "Channels")).toBe(window);
  }
  for (const title of ["", "Default IME", "Channels Setup", "My Channels"]) expect(shownWindow([{ ...open, title }], "Channels")).toBeNull();
});
