import { expect, test } from "bun:test";

import { firstShow } from "../desktop/src/first-show.ts";

const WITHIN = 30;
const past = () => Bun.sleep(WITHIN * 3);

function rig() {
  const seen: string[] = [];
  const first = firstShow({ show: () => void seen.push("show"), late: (waited) => void seen.push(`late ${waited}`) }, WITHIN);
  return { seen, first };
}

test("a window whose page is never ready shows after the limit, and the log says so", async () => {
  const { seen, first } = rig();
  expect(seen).toEqual([]);
  await past();
  expect(seen).toEqual(["late 30", "show"]);
  first.ready();
  expect(seen).toEqual(["late 30", "show"]);
});

test("on a normal start the window shows once, when its page is ready", async () => {
  const { seen, first } = rig();
  first.ready();
  await past();
  expect(seen).toEqual(["show"]);
});

test("a window that closed before its page was ready isn't shown any more", async () => {
  const { seen, first } = rig();
  first.gone();
  first.ready();
  await past();
  expect(seen).toEqual([]);
});
