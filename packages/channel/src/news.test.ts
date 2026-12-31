import { describe, expect, test } from "bun:test";

import { badgeTotal, markNeeds, markSeen, needsNow, newsTotal, nextWithNews, rowNews, withHeads, type Mark } from "./news.ts";
import { readerOf, type Reader } from "./reader.ts";

const [a, b, c, z] = ["a", "b", "c", "z"].map((room) => readerOf(room, "pk-jow")) as [Reader, Reader, Reader, Reader];

const marks: Record<string, Mark> = { [a]: { seen: 5, needs: 0 }, [b]: { seen: 9, needs: 2 }, [c]: { seen: 3, needs: 0 } };

describe("rowNews", () => {
  test("a closed channel is new when its head passed what this browser saw", () => {
    expect(rowNews({ reader: a, head: 6 }, marks, null)).toEqual({ open: false, fresh: true, count: 0, needs: 0, mentions: 0 });
    expect(rowNews({ reader: a, head: 5 }, marks, null).fresh).toBe(false);
    // Questions waiting when it was left stay on the row.
    expect(rowNews({ reader: b, head: 9 }, marks, null)).toEqual({ open: false, fresh: false, count: 0, needs: 2, mentions: 0 });
  });

  test("no head (signed out, quiet, or past the cap) or no mark yet is never new", () => {
    expect(rowNews({ reader: a }, marks, null).fresh).toBe(false);
    expect(rowNews({ reader: z, head: 100 }, marks, null).fresh).toBe(false);
  });

  test("the open channel counts exactly, whatever its head says", () => {
    expect(rowNews({ reader: a, head: 50 }, marks, { reader: a, unread: 0, needs: 1, mentions: 0 })).toEqual({ open: true, fresh: false, count: 0, needs: 1, mentions: 0 });
    expect(rowNews({ reader: a, head: 50 }, marks, { reader: a, unread: 3, needs: 0, mentions: 0 })).toEqual({ open: true, fresh: true, count: 3, needs: 0, mentions: 0 });
  });
});

test("while part of the history is missing, the questions counted never drop below the ones known before", () => {
  const asks = readerOf("asks", "pk-jow");
  markSeen(asks, 9, 2);
  expect(needsNow(asks, 0, false)).toBe(2);
  expect(needsNow(asks, 3, false)).toBe(3);
  markNeeds(asks, needsNow(asks, 0, false));
  expect(needsNow(asks, 0, false)).toBe(2);
  expect(needsNow(asks, 0, true)).toBe(0);
  expect(needsNow(readerOf("never seen", "pk-jow"), 1, false)).toBe(1);
});

test("the tab total: the open channel's count, plus one per other channel with news", () => {
  const open = { reader: a, unread: 3, needs: 1, mentions: 0 };
  const news = [rowNews({ reader: a, head: 9 }, marks, open), rowNews({ reader: b, head: 12 }, marks, open), rowNews({ reader: c, head: 4 }, marks, open), rowNews({ reader: z }, marks, open)];
  expect(newsTotal(news)).toBe(3 + 1 + 1);
  expect(newsTotal([rowNews({ reader: a, head: 9 }, marks, { reader: a, unread: 0, needs: 4, mentions: 0 })])).toBe(0);
});

test("Alt+↓/↑ skip quiet channels and the open one, and wrap around", () => {
  const rows = ["a", "b", "c", "d"];
  const n = (fresh: boolean, open = false) => ({ open, fresh, count: 0, needs: 0, mentions: 0 });
  const news = [n(false, true), n(false), n(true), n(false)];
  expect(nextWithNews(rows, news, 0, 1)).toBe("c");
  expect(nextWithNews(rows, news, 0, -1)).toBe("c");
  expect(nextWithNews(rows, news, 2, 1)).toBeNull();
  // Nothing open: from the top, or from the bottom going up.
  expect(nextWithNews(rows, [n(false), n(true), n(false), n(true)], -1, 1)).toBe("b");
  expect(nextWithNews(rows, [n(false), n(true), n(false), n(true)], -1, -1)).toBe("d");
});

test("withHeads stashes polled seqs so a closed row can be fresh", () => {
  const listed: { room: string; reader: Reader; head?: number }[] = [{ room: "a", reader: a }];
  expect(withHeads(listed, {})[0]!.head).toBeUndefined();
  expect(withHeads(listed, { a: 6 })[0]!.head).toBe(6);
  expect(rowNews(withHeads(listed, { a: 6 })[0]!, marks, null).fresh).toBe(true);
  expect(rowNews(withHeads(listed, { a: 5 })[0]!, marks, null).fresh).toBe(false);
});

test("the dock badge counts mentions and questions, not every unread message (T947)", () => {
  const open = { reader: a, unread: 3, needs: 1, mentions: 2 };
  const news = [rowNews({ reader: a, head: 9 }, marks, open), rowNews({ reader: b, head: 12 }, marks, open), rowNews({ reader: c, head: 4 }, marks, open)];
  expect(badgeTotal(news)).toBe(2 + 1 + 1);
});
