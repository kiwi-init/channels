import { expect, test } from "bun:test";
import { showFrom, showWithin } from "../desktop/src/show-guard.ts";

test("a window whose page never gets ready is shown anyway after the wait, and main.log hears why (T1764)", async () => {
  const seen: string[] = [];
  let shown = false;
  const guard = showWithin(15, { shown: () => shown, show: () => void ((shown = true), seen.push("show")), late: (ms) => void seen.push(`late ${ms}`) });
  expect(seen).toEqual([]);
  await guard.waited;
  expect(seen).toEqual(["late 15", "show"]);
});

test("a window already on screen is left alone", async () => {
  const seen: string[] = [];
  const guard = showWithin(10, { shown: () => true, show: () => void seen.push("show"), late: () => void seen.push("late") });
  await guard.waited;
  expect(seen).toEqual([]);
});

test("a cancelled guard never shows", async () => {
  const seen: string[] = [];
  const guard = showWithin(10, { shown: () => false, show: () => void seen.push("show"), late: () => void seen.push("late") });
  guard.cancel();
  await new Promise((r) => setTimeout(r, 30));
  expect(seen).toEqual([]);
});

test("a window shows at once unless the taskbar still needs time to read a changed icon, and then only what is left of it", () => {
  const seen: string[] = [];
  const later = (ms: number, act: () => void): void => void (seen.push(`wait ${ms}`), act());
  showFrom(0, 5_000, () => void seen.push("show"), later);
  showFrom(4_000, 5_000, () => void seen.push("show"), later);
  expect(seen).toEqual(["show", "show"]);
  showFrom(8_000, 5_000, () => void seen.push("show"), later);
  expect(seen).toEqual(["show", "show", "wait 3000", "show"]);
});
