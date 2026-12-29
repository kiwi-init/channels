import { describe, expect, test } from "bun:test";
import type { Message } from "@kiwi/core/protocol.ts";
import { formatStatus, formatTasks } from "@kiwi/core/format.ts";
import { formatSpec } from "@kiwi/core/spec-lines.ts";
import { askWords, fold, type FoldBase, type Roster } from "@kiwi/core/state.ts";

interface Quotes {
  roster: Roster;
  now: number;
  cases: { name: string; messages: Message[]; base?: FoldBase; me: string | null; line: string; asked?: string }[];
}

const { roster, now, cases }: Quotes = await Bun.file(new URL("../rust/kiwi-core/vectors/quotes.json", import.meta.url)).json();

describe("a request's words show to those who can open its room", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", (_, c) => {
    const state = fold(c.messages, roster, now, null, null, c.base ?? null);
    const me = c.me ?? undefined;
    expect(formatTasks(state, "kiwi", { ...(me ? { me } : {}) })).toContain(c.line);
    if (me) expect(formatStatus({ alias: "dev", check: "ok", me, state, online: new Map(), unread: 0, now })).toContain(c.line);
    const spec = state.specs.get(2);
    expect(spec ? formatSpec(state, spec, undefined, me).split("\n")[1] : undefined).toBe(c.asked);
    const head = state.askHeads.get(2);
    if (!head) throw new Error("no request #2");
    expect(askWords(state, head, me) !== null).toBe(c.line.includes("“"));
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
