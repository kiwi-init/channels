import { describe, expect, test } from "bun:test";
import { cleanActivity } from "@kiwi/core/activity.ts";
import { cleanCard } from "@kiwi/core/protocol-checks.ts";
import { inlineText } from "@kiwi/core/names.ts";
import * as base from "./fixtures/text-sanitizers.ts";

const codepoints = [
  ...Array.from({ length: 32 }, (_, i) => i),
  ...Array.from({ length: 33 }, (_, i) => 0x7f + i),
  ...Array.from({ length: 5 }, (_, i) => 0x200b + i),
  ...Array.from({ length: 7 }, (_, i) => 0x2028 + i),
  ...Array.from({ length: 10 }, (_, i) => 0x2060 + i),
  0xfeff,
  0x00a0,
  0x1680,
  0x2000,
  0x2007,
  0x202f,
  0x205f,
  0x3000,
];
const corpus: unknown[] = [
  undefined,
  null,
  false,
  true,
  0,
  42,
  NaN,
  Infinity,
  {},
  [],
  ["text"],
  { toString: () => "text" },
  "",
  " ",
  "\t\n\r",
  "one  two",
  " one\t\n\u0000two ",
  "é\u0301 🥝 漢字",
  "\ud800",
  "\udfff",
  "a\ud800b\udfffc",
  ...[39, 40, 41, 59, 60, 61, 119, 120, 121, 499, 500, 501, 1000].flatMap((length) => ["x".repeat(length), "🥝".repeat(length), "x".repeat(length - 1) + "🥝"]),
  ...codepoints.flatMap((code) => {
    const character = String.fromCodePoint(code);
    return [character, `a${character}b`, ` a${character}${character}  b `];
  }),
  codepoints.map((code) => String.fromCodePoint(code)).join(""),
];

const wholeWhenCut = (input: unknown, said: string): string => (typeof input === "string" && input.length > 40 ? said.replace(/\\ud[89ab][0-9a-f]{2}(?=")/g, "") : said);

const withoutHalf = (cut: string): string => cut.replace(/[\ud800-\udbff]…$/, "…");

describe(`sanitizer output matches original callers at ${base.SANITIZER_BASE}`, () => {
  for (const [index, input] of corpus.entries()) {
    test(`card input ${index}`, () => {
      const card = { os: input, arch: input, harness: input, model: input, cpu: input, memory: input, repo: input, branch: input, note: input, tools: [input, "kept"] };
      expect(JSON.stringify(cleanCard(card))).toBe(wholeWhenCut(input, JSON.stringify(base.cleanCard(card))));
      expect(JSON.stringify(cleanCard(input))).toBe(JSON.stringify(base.cleanCard(input)));
    });
    test(`activity input ${index}`, () => {
      for (const state of ["working", "waiting", "idle", "unknown", "invalid"]) {
        const activity = { state, tool: input, model: input, since: 123, context: { used: 10, window: 100 } };
        expect(JSON.stringify(cleanActivity(activity))).toBe(wholeWhenCut(input, JSON.stringify(base.cleanActivity(activity))));
      }
      expect(JSON.stringify(cleanActivity(input))).toBe(JSON.stringify(base.cleanActivity(input)));
    });
    test(`inline text input ${index}`, () => {
      expect(inlineText(input)).toBe(withoutHalf(base.inlineText(input)));
      for (const max of [-1, 0]) expect(inlineText(input, max)).toBe(base.inlineText(input, max));
      for (const max of [1, 2, 40, 60, 120, 500]) expect(inlineText(input, max)).toBe(withoutHalf(base.inlineText(input, max)));
    });
  }

  test("card pruning, tool limits, arrays and objects keep original behavior", () => {
    for (const tools of [[], Array(45).fill("tool"), ["", null, 3, "first", "a\n\nlast"], "not-an-array", undefined]) {
      const card = { os: " linux ", tools, extra: "ignored", note: "n".repeat(501), fresh: 7, session: "ignored" };
      expect(JSON.stringify(cleanCard(card))).toBe(JSON.stringify(base.cleanCard(card)));
    }
    expect(cleanCard({ model: "a  b" })).toEqual({ model: "a  b" });
    expect(cleanCard({ model: "a\u202eb" })).toEqual({ model: "a\u202eb" });
    expect(cleanCard({ model: "a\u0000\u0001b" })).toEqual({ model: "a b" });
  });

  test("a line cut at its limit never ends in half a character", () => {
    const at = (max: number) => "x".repeat(max - 1) + "🥝";
    expect(cleanCard({ model: at(120), note: at(500), tools: [at(40)] })).toEqual({ model: "x".repeat(119), note: "x".repeat(499), tools: ["x".repeat(39)] });
    expect(cleanCard({ model: at(119) })?.model).toBe(at(119));
    expect(cleanActivity({ state: "working", tool: at(60), model: at(120), harness: at(40), limit: at(300) })).toEqual({
      state: "working",
      tool: "x".repeat(59),
      model: "x".repeat(119),
      harness: "x".repeat(39),
      limit: "x".repeat(299),
    });
  });

  test("activity state, timestamp and context boundaries keep original behavior", () => {
    for (const state of ["working", "waiting", "idle", "unknown", null, 0, "other"]) {
      for (const since of [undefined, null, 0, -1, NaN, Infinity, 123]) {
        for (const context of [undefined, null, {}, { used: 0 }, { used: 1, window: 0 }, { used: 1, window: 2 }, { used: 100_000_000 }, { used: 100_000_001 }, { used: 1.5 }, { used: "1" }]) {
          const activity = { state, tool: " t\nool ", model: "m  odel", since, context, ignored: true };
          expect(JSON.stringify(cleanActivity(activity))).toBe(JSON.stringify(base.cleanActivity(activity)));
        }
      }
    }
    expect(cleanActivity({ state: "unknown", tool: "hidden", model: "shown" })).toEqual({ state: "unknown", model: "shown" });
  });

  test("an idle agent keeps what became of its command, and only a clean one", () => {
    const command = (state: string, said: unknown) => cleanActivity({ state, command: said })?.command;
    expect(command("idle", { kind: "waits", what: " Run\nthe tests ", x: 1 })).toEqual({ kind: "waits", what: "Run the tests" });
    expect(command("working", { kind: "waits", what: "Run the tests" })).toBeUndefined();
    expect(command("idle", { kind: "waits", what: "x".repeat(300) })).toEqual({ kind: "waits", what: "x".repeat(200) });
    expect(command("idle", { kind: "waits", what: "x".repeat(199) + "😀" })).toEqual({ kind: "waits", what: "x".repeat(199) });
    expect(command("idle", { kind: "waits", what: "x".repeat(198) + "😀" })).toEqual({ kind: "waits", what: "x".repeat(198) + "😀" });
    expect(command("idle", { kind: "ended", after: 7_200_000 })).toEqual({ kind: "ended", after: 7_200_000 });
    for (const bad of [
      "waits",
      { kind: "waits", what: " " },
      { kind: "ended" },
      { kind: "ended", after: 0 },
      { kind: "ended", after: 1.5 },
      { kind: "ended", after: 1e12 },
      { kind: "other", what: "x" },
    ])
      expect(command("idle", bad)).toBeUndefined();
  });

  test("inline text retains its distinct character, whitespace and ellipsis policies", () => {
    const input = "a  b\u202ec";
    expect(inlineText(input)).toBe(base.inlineText(input));
    expect(inlineText(input)).toBe("a b c");
    expect(cleanCard({ model: input })?.model).toBe(input);
    expect(inlineText("abcdef", 4)).toBe("abc…");
    expect(cleanActivity({ state: "idle", tool: "x".repeat(61) })?.tool).toBe("x".repeat(60));
  });
});
