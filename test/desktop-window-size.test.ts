import { expect, test } from "bun:test";
import { minWindowWidth } from "../desktop/src/window-size.ts";

test("a Linux window fits half a 1366px laptop screen, as tiling compositors size it", () => {
  expect(minWindowWidth("linux")).toBeLessThanOrEqual(1366 / 2 - 8);
});
