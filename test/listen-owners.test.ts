import { expect, test } from "bun:test";
import { ownersOf, ownersUp } from "../src/cli/commands/listen.ts";

test("a listener started by a harness lives while the harness, its parent and its grandparent do", () => {
  const o = ownersOf(42, 700, () => 600);
  expect(o).toEqual({ harness: 42, parent: 700, grandparent: 600 });
  expect(
    ownersUp(
      o,
      () => 700,
      () => true,
    ),
  ).toBe(true);
});

test("a listener ends once the harness that started it is gone", () => {
  expect(
    ownersUp(
      ownersOf(42, 700, () => 600),
      () => 700,
      (pid) => pid !== 42,
    ),
  ).toBe(false);
});

test("a listener ends once its parent is gone and it was handed to launchd or init", () => {
  const o = ownersOf(undefined, 700, () => 600);
  expect(
    ownersUp(
      o,
      () => 1,
      () => true,
    ),
  ).toBe(false);
  expect(
    ownersUp(
      o,
      () => 812,
      () => true,
    ),
  ).toBe(false);
});

test("a listener ends once the process above its shell is gone, though the shell still waits on it", () => {
  expect(
    ownersUp(
      ownersOf(undefined, 700, () => 600),
      () => 700,
      (pid) => pid !== 600,
    ),
  ).toBe(false);
});

test("a listener started by launchd, init or a service manager keeps running", () => {
  const o = ownersOf(undefined, 1, () => 0);
  expect(o.grandparent).toBeNull();
  expect(
    ownersUp(
      o,
      () => 1,
      () => false,
    ),
  ).toBe(true);
  expect(
    ownersUp(
      ownersOf(undefined, 700, () => 1),
      () => 700,
      () => false,
    ),
  ).toBe(true);
});
