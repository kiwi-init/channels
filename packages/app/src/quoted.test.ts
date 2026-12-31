import { expect, test } from "bun:test";

import { MAX_BODY_LENGTH } from "@kiwi/core/protocol.ts";

import { quotedAbove } from "./quoted.ts";

test("the answered words stand above the text as one short quoted line", () => {
  expect(quotedAbove("can you\n\ncome at ten?", "yes")).toBe("> `can you come at ten?`\n\nyes");
  const long = quotedAbove("x".repeat(500), "yes");
  expect(long.split("\n")[0]).toHaveLength(144);
  expect(long).toEndWith("…`\n\nyes");
});

test("with nothing to quote, or no space for it, the text goes as it is", () => {
  expect(quotedAbove("  \n", "yes")).toBe("yes");
  const full = "y".repeat(MAX_BODY_LENGTH);
  expect(quotedAbove("can you come?", full)).toBe(full);
});

test("an emoji at the cut goes whole or not at all", () => {
  const cut = quotedAbove(`${"x".repeat(138)}😀${"y".repeat(50)}`, "yes");
  expect(cut).toBe(`> \`${"x".repeat(138)}…\`\n\nyes`);
  expect(cut.isWellFormed()).toBe(true);
});

test("backticks in the answered words can't end the quote", () => {
  expect(quotedAbove("run ``x`` and `y", "yes")).toBe("> ``` run ``x`` and `y ```\n\nyes");
});
