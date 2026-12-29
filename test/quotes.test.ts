import { describe, expect, test } from "bun:test";
import type { Message } from "@kiwi/core/protocol.ts";
import { formatStatus } from "@kiwi/core/format.ts";
import { formatSpec } from "@kiwi/core/spec-lines.ts";
import { askWords, fold, type FoldBase, type Roster } from "@kiwi/core/state.ts";

interface Quotes {
  roster: Roster;
  now: number;
  cases: { name: string; messages: Message[]; base?: FoldBase; line: string; asked?: string }[];
}

const { roster, now, cases }: Quotes = await Bun.file(new URL("../rust/kiwi-core/vectors/quotes.json", import.meta.url)).json();

describe("a request is quoted only where its room is known and open to the reader", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const state = fold(c.messages, roster, now, null, null, c.base ?? null);
    const status = formatStatus({ alias: "dev", check: "ok", me: "atlas", state, online: new Map(), unread: 0, now });
    expect(status).toContain(c.line);
    const spec = state.specs.get(2);
    expect(spec ? formatSpec(state, spec).split("\n")[1] : undefined).toBe(c.asked);
    const head = state.askHeads.get(2);
    if (!head) throw new Error("no request #2");
    expect(askWords(state, head) !== null).toBe(c.line.includes("“"));
  });
});

const readers = /\b(?:head|h|ask|h\.ask)\??\.words\b/;

test("only askWords reads the stored words of a request", async () => {
  const found: string[] = [];
  for (const root of ["packages/core/src", "packages/app/src", "packages/channel/src", "src", "ios/engine", "ui/src"])
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(new URL(`../${root}`, import.meta.url).pathname)) {
      if (/\.test\.tsx?$/.test(file)) continue;
      const text = await Bun.file(new URL(`../${root}/${file}`, import.meta.url)).text();
      if (text.includes("askHeads") && readers.test(text)) found.push(`${root}/${file}`);
    }
  expect(found).toEqual(["packages/core/src/state/asks.ts"]);
});
