import { describe, expect, test } from "bun:test";
import { openLink } from "@kiwi/core/open-link.ts";

import { opensChannel } from "../desktop/src/deep-links.ts";

const TAG = "ab".repeat(16);

describe("the links the app's main process hands to its window", () => {
  test("an invite, a message link and a well-formed open link go through", () => {
    for (const link of ["kiwi://join/mc2-abc", "kiwi://join/mc2-abc?m=12", openLink(TAG), openLink(TAG, { ask: 899 }), openLink(TAG, { task: 7 })]) expect(opensChannel(link)).toBe(link);
  });

  test("an open link that isn't exactly a channel tag and one ask or task is dropped, like any other kiwi:// link", () => {
    for (const link of [
      `kiwi://open/${TAG}?ask=1&x=2`,
      `kiwi://open/${TAG}?ask=1#x`,
      "kiwi://open/mc2-abc?ask=1",
      `kiwi://open/${TAG}/extra`,
      "kiwi://other/x",
      `${openLink(TAG)}${"?".repeat(2100)}`,
      7,
      null,
    ])
      expect([link, opensChannel(link)]).toEqual([link, null]);
  });
});
