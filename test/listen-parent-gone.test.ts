import { expect, test } from "bun:test";
import { sessionUp } from "../src/hooks/listen.ts";

test("a listener with a named harness process lives while that process does", () => {
  expect(
    sessionUp(
      42,
      7,
      () => 1,
      (pid) => pid === 42,
    ),
  ).toBe(true);
  expect(
    sessionUp(
      42,
      7,
      () => 7,
      () => false,
    ),
  ).toBe(false);
});

test("a listener with no harness process ends once its parent is gone", () => {
  expect(sessionUp(undefined, 700, () => 700)).toBe(true);
  expect(sessionUp(undefined, 700, () => 1)).toBe(false);
  expect(sessionUp(undefined, 700, () => 812)).toBe(false);
});
