import { describe, expect, test } from "bun:test";
import { newChannelKey } from "@kiwi/core/crypto.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { mergeMarks, NOTE_MAX_BYTES, noteId, noteMarks, openNote, sameMarks, sealNote, type Marks } from "@kiwi/core/note.ts";

const PART = 2 ** 22;
const threads = (count: number, first = 1): Marks => Object.fromEntries(Array.from({ length: count }, (_, i) => [`thread:${first + i}`, first + i]));
const longNames = (count: number, letter: string, first: number): Marks => Object.fromEntries(Array.from({ length: count }, (_, i) => [`dm:${letter.repeat(1 + ((i * 37) % 90))}~${i}`, first + i]));

async function boxOf(marks: Marks) {
  const key = newChannelKey();
  const id = await noteId("room", key);
  const box = await sealNote(key, "room", id, await generateIdentity("ana"), marks);
  return { box, opened: await openNote(key, "room", id, box) };
}

function untilStill(start: Marks, devices: readonly Marks[]): { note: Marks; writes: number } {
  let note = start;
  let writes = 0;
  for (let quiet = 0, turn = 0; quiet < devices.length; turn++) {
    const next = noteMarks(mergeMarks(note, devices[turn % devices.length]!));
    if (sameMarks(next, note)) quiet++;
    else {
      quiet = 0;
      writes++;
      note = next;
    }
    if (writes > 200) throw new Error("the devices keep writing in turn");
  }
  return { note, writes };
}

describe("a person's note of read marks never outgrows what every device can read", () => {
  test("above 2,000 places the ones read longest ago go, and the floor and #general stay", () => {
    const kept = noteMarks({ floor: 1, main: 2, ...threads(3_000, 10) });
    expect(Object.keys(kept).length).toBeLessThanOrEqual(2_000);
    expect(kept).toMatchObject({ floor: 1, main: 2, "thread:3009": 3009 });
    expect(kept["thread:10"]).toBeUndefined();
  });

  test("a mark that holds more than a message number is weighed by its message, not by its size", () => {
    const kept = noteMarks({ ...threads(3_000, 10), "follow:7": 2_000, "follow:3004": 6_009 });
    expect(kept["follow:3004"]).toBe(6_009);
    expect(kept["follow:7"]).toBeUndefined();
    const chats = noteMarks({ ...longNames(2_500, "a", 10), "shown:owl": 5 * PART + 1, "shown:fox": 3_005 * PART + 1 });
    expect(chats["shown:fox"]).toBe(3_005 * PART + 1);
    expect(chats["shown:owl"]).toBeUndefined();
  });

  test("a mark whose absence hides news stays longer than one whose absence only shows a badge too many", () => {
    const old = { "room:design": 1, "task:7": 2, "thread:8": 3, "aside:owl": 4, "follow:8": 17 };
    const kept = noteMarks({ ...longNames(2_500, "a", 1_000), ...old });
    expect(kept).toMatchObject(old);
    expect(noteMarks({ ...threads(3_000, 10), "room:design": 1 })["room:design"]).toBe(1);
  });

  test("the box fits at the relay with long names, wide letters and the largest marks", async () => {
    for (const letter of ["a", "ü", "日", '"', "\u0001"]) {
      const all = Object.fromEntries(Array.from({ length: 2_500 }, (_, i) => [`dm:${letter.repeat(i % 150)}~${i}`, Number.MAX_SAFE_INTEGER - i]));
      const { box, opened } = await boxOf(noteMarks(all));
      expect(box.length).toBeLessThanOrEqual(NOTE_MAX_BYTES);
      expect(opened?.marks).toEqual(noteMarks(all));
    }
  });

  test("a note that is over the limit already can be read whole, also with a name that is too long", async () => {
    const over = { ...threads(2_300), [`dm:${"a".repeat(220)}~b`]: 4 };
    expect((await boxOf(over)).opened?.marks).toEqual(over);
  });

  test("what is dropped doesn't come back from another device's disk", () => {
    const note = noteMarks(threads(3_000));
    expect(untilStill(note, [threads(1_000), threads(1_200)])).toEqual({ note, writes: 0 });
  });

  test("devices that hold different places come to rest, whatever the lengths of their names", () => {
    const devices = [longNames(1_500, "a", 1), longNames(1_500, "b", 400), longNames(1_500, "日", 900)];
    const first = untilStill({}, devices);
    expect(first.writes).toBeLessThanOrEqual(6);
    expect(untilStill(first.note, [...devices].reverse())).toEqual({ note: first.note, writes: 0 });
  });

  test("two places of which only one fits don't push each other out in turn", () => {
    const entry = (letter: string, bytes: number, at: number): Marks => ({ [`dm:${letter.repeat(bytes - 23)}`]: at });
    const size = (marks: Marks): number => Object.keys(marks).reduce((sum, key) => sum + key.length + 20, 0);
    const full = { ...Object.fromEntries(Array.from({ length: 1_593 }, (_, i) => [`dm:${1_000 + i}abc`, 1_000 + i])), ...entry("f", 114, 5_000) };
    expect([size(full), sameMarks(noteMarks(full), full)]).toEqual([48_000 - 96, true]);
    const [x, a, b, c] = [entry("x", 46, 904), entry("a", 70, 903), entry("b", 50, 902), entry("c", 26, 901)];
    const large = entry("l", 100, 905);
    expect(sameMarks(noteMarks({ ...full, ...large }), full)).toBe(true);
    expect([a, b, c].map((one) => sameMarks(noteMarks({ ...full, ...one }), { ...full, ...one }))).toEqual([true, true, true]);
    expect(noteMarks({ ...full, ...a, ...b })).toEqual({ ...full, ...a });
    expect(untilStill(full, [b, large]).note).toEqual({ ...full, ...b });
    expect(untilStill(full, [c, b, a]).writes).toBeLessThanOrEqual(3);
    const { note } = untilStill(full, [{ ...a, ...b, ...c }, c]);
    expect(untilStill(note, [x, { ...a, ...b, ...c }, c]).writes).toBeLessThanOrEqual(3);
  });

  test("a mark that gains a digit stays in", () => {
    const full = noteMarks({ ...longNames(2_500, "a", 1_000), "task:3": 999_999 });
    expect(untilStill(full, [{ "task:3": 1_000_000 }, { "task:3": 999_999 }])).toMatchObject({ writes: 1, note: { "task:3": 1_000_000 } });
  });
});
