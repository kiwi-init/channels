import { expect, test } from "bun:test";
import { liveSelf } from "../src/hooks/self.ts";

const only =
  (...files: string[]) =>
  (f: string) =>
    files.includes(f);

test("a kiwi whose own binary is still there starts itself", () => {
  expect(liveSelf(["/app/bin/kiwi-2026.12.10"], "/h/.kiwi/bin/kiwi", only("/app/bin/kiwi-2026.12.10", "/h/.kiwi/bin/kiwi"))).toEqual(["/app/bin/kiwi-2026.12.10"]);
});

test("an update deleted this kiwi's versioned binary: the installed kiwi starts instead", () => {
  expect(liveSelf(["/app/bin/kiwi-2026.12.10-rc.1"], "/h/.kiwi/bin/kiwi", only("/h/.kiwi/bin/kiwi"))).toEqual(["/h/.kiwi/bin/kiwi"]);
});

test("with nothing installed either, the original command stays so the error names it", () => {
  expect(liveSelf(["/app/bin/kiwi-old"], "/h/.kiwi/bin/kiwi", only())).toEqual(["/app/bin/kiwi-old"]);
});

test("a kiwi run from source keeps its bun and script", () => {
  expect(liveSelf(["/gone/bun", "/repo/src/cli/main.ts"], "/h/.kiwi/bin/kiwi", only("/h/.kiwi/bin/kiwi"))).toEqual(["/gone/bun", "/repo/src/cli/main.ts"]);
});
