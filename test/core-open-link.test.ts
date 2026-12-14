import { describe, expect, test } from "bun:test";
import { openAt, openLink, openTag } from "@kiwi/core/open-link.ts";

const ROOM = "ab".repeat(16);
const TAG = await openTag(ROOM);

describe("a link that opens the app at a channel's ask or task", () => {
  test("a built link reads back as its channel and item", () => {
    expect(openLink(TAG)).toBe(`kiwi://open/${TAG}`);
    expect(openLink(TAG, { ask: 899 })).toBe(`kiwi://open/${TAG}?ask=899`);
    expect(openLink(TAG, { task: 7 })).toBe(`kiwi://open/${TAG}?task=T7`);
    expect(openAt(openLink(TAG))).toEqual({ channel: TAG, item: null });
    expect(openAt(openLink(TAG, { ask: 899 }))).toEqual({ channel: TAG, item: { ask: 899 } });
    expect(openAt(openLink(TAG, { task: 7 }))).toEqual({ channel: TAG, item: { task: 7 } });
    expect(openAt(`  kiwi://open/${TAG}/?task=T7 `)).toEqual({ channel: TAG, item: { task: 7 } });
  });

  test("it names a channel by a tag made from its room: not the room id, and not a join code, so it can't serve as an invite", async () => {
    expect(TAG).toMatch(/^[0-9a-f]{32}$/);
    expect(TAG).not.toBe(ROOM);
    expect(await openTag(ROOM)).toBe(TAG);
    expect(await openTag("cd".repeat(16))).not.toBe(TAG);
    for (const invite of [`kiwi://open/mc2-4u2dwIeijB9T9jh4JERA4Q-62qozsSxRQzg3q6a`, `kiwi://open/mc2-4u2dwIeijB9T9jh4JERA4Q-62qozsSxRQzg3q6a?ask=3`, `kiwi://join/${TAG}?ask=3`])
      expect(openAt(invite)).toBeNull();
  });

  test("anything else opens nothing", () => {
    for (const bad of [
      `kiwi://open/`,
      `kiwi://open/${TAG.toUpperCase()}`,
      `kiwi://open/${TAG}0`,
      `kiwi://open/${TAG.slice(1)}`,
      `kiwi://open/${TAG}?ask=0`,
      `kiwi://open/${TAG}?ask=-3`,
      `kiwi://open/${TAG}?ask=7x`,
      `kiwi://open/${TAG}?ask=7&task=T7`,
      `kiwi://open/${TAG}?task=7`,
      `kiwi://open/${TAG}?task=T0`,
      `kiwi://open/${TAG}?m=7`,
      `kiwi://open/${TAG}?ask=99999999999999999`,
      `kiwi://open/${TAG}/../x?ask=7`,
      `kiwi://open/${TAG}#ask=7`,
      `https://x.test/open/${TAG}?ask=7`,
      `kiwi://open/${TAG}?ask=7\nkiwi://join/x`,
    ])
      expect([bad, openAt(bad)]).toEqual([bad, null]);
  });
});
