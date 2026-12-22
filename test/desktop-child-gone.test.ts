import { expect, test } from "bun:test";

import { childGoneError, KEYS_SERVICE } from "../desktop/src/child-gone.ts";

const keys = (reason: string, exitCode: number) => ({ type: "Utility", name: KEYS_SERVICE, reason, exitCode });

test("the app stopping its own keys process at quit is no error", () => {
  expect(childGoneError(keys("killed", 15), true)).toBeNull();
  expect(childGoneError(keys("clean-exit", 0), false)).toBeNull();
});

test("a keys process that dies on its own is an error, also while the app quits", () => {
  expect(childGoneError(keys("killed", 15), false)?.message).toBe("Electron's Channels Keys process ended (killed, exit 15)");
  expect(childGoneError(keys("crashed", 11), true)?.message).toBe("Electron's Channels Keys process ended (crashed, exit 11)");
});

test("another process that dies is an error, also while the app quits", () => {
  expect(childGoneError({ type: "GPU", reason: "killed", exitCode: 15 }, true)?.message).toBe("Electron's GPU process ended (killed, exit 15)");
});
