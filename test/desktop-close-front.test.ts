import { describe, expect, test } from "bun:test";

import { closeFront } from "../desktop/src/close-front.ts";

function app(page: boolean) {
  const told: number[] = [];
  const timers = new Map<number, () => void>();
  const waits: number[] = [];
  let closed = 0;
  let next = 0;
  const front = closeFront({
    tell: (request) => page && told.push(request) > 0,
    close: () => void closed++,
    later: (work, ms) => {
      const id = ++next;
      waits.push(ms);
      timers.set(id, work);
      return () => void timers.delete(id);
    },
  });
  const passes = (): void => {
    const due = [...timers.values()];
    timers.clear();
    for (const work of due) work();
  };
  return { front, told, waits, passes, closed: () => closed };
}

describe("Close asks the page what is in front", () => {
  test("a page that takes the request decides; the app leaves the window alone", () => {
    const a = app(true);
    a.front.ask();
    expect(a.told).toEqual([1]);
    expect(a.front.taken(1)).toBe(true);
    a.passes();
    expect(a.closed()).toBe(0);
  });

  test("a page that hangs: after a second the app closes the window, and the page that wakes later may close nothing", () => {
    const a = app(true);
    a.front.ask();
    expect(a.waits).toEqual([1_000]);
    a.passes();
    expect(a.closed()).toBe(1);
    expect(a.front.taken(1)).toBe(false);
  });

  test("with no page yet the window closes at once", () => {
    const a = app(false);
    a.front.ask();
    expect(a.closed()).toBe(1);
    expect(a.waits).toEqual([]);
  });

  test("pressed again while the page hangs, it stays one request; the next one has a new number", () => {
    const a = app(true);
    a.front.ask();
    a.front.ask();
    expect(a.told).toEqual([1]);
    a.passes();
    expect(a.closed()).toBe(1);
    a.front.ask();
    expect(a.told).toEqual([1, 2]);
    expect(a.front.taken(1)).toBe(false);
    expect(a.front.taken(2)).toBe(true);
    expect(a.front.taken(2)).toBe(false);
  });
});
