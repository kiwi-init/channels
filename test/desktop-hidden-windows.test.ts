import { expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../desktop/src");
const NEVER_ON_WINDOWS = ["host-eb.ts", "host-el.ts", "legacy-keys.ts", "menus-el.ts", "open.ts", "secret-service.ts", "secret-tool.ts", "signer.ts", "updater.ts", "wallpaper-path.ts"];

function starts(source: string): string[] {
  return [...source.matchAll(/(?<![\w.])(?:execFile|execFileSync|spawn|spawnSync)\(/g)].map((call) => {
    let depth = 0;
    for (let at = call.index + call[0].length - 1; at < source.length; at++) {
      if (source[at] === "(") depth++;
      if (source[at] === ")" && --depth === 0) return source.slice(call.index, at + 1);
    }
    throw new Error(`no end to ${call[0]}`);
  });
}

test("a program the app starts on Windows opens no terminal window (#3532)", () => {
  const startsPrograms = [...new Glob("**/*.ts").scanSync(SRC)]
    .map((file) => file.replaceAll("\\", "/"))
    .map((file) => ({ file, source: readFileSync(join(SRC, file), "utf8") }))
    .filter(({ source }) => /from "(?:node:)?child_process"/.test(source));
  expect(startsPrograms.map(({ file }) => file)).toEqual(expect.arrayContaining(NEVER_ON_WINDOWS));

  const onWindows = startsPrograms.filter(({ file }) => !NEVER_ON_WINDOWS.includes(file)).sort((a, b) => a.file.localeCompare(b.file));
  expect(onWindows.map(({ file }) => file)).toEqual(["cli.ts", "daemon-client.ts", "ipc/kiwi.ts"]);
  for (const { file, source } of onWindows) {
    const all = starts(source);
    expect(all.length, file).toBeGreaterThan(0);
    expect(
      all.filter((call) => !call.includes("windowsHide: true")),
      file,
    ).toEqual([]);
  }
});
