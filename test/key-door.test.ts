import { Glob } from "bun";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DOORS = ["src/config/identities.ts", "rust/kiwi-daemon/src/session/key_files.rs"];
const NAMES_A_KEY = /["'`]identities\b|\b(identityDir|identity_dir|identity_path|identity_file|keyPath|sharedPath)\(/;
const CHANGES =
  /\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rename|renameSync|writeFile|writeFileSync|writePrivate|copyFile|copyFileSync|cp|cpSync|remove_file|remove_dir|remove_dir_all|write_private|copy|hard_link|write)\(|\bfiles\.(file|dir)\(/;

function changesKeys(text: string): string[] {
  const code = text.split(/^#\[cfg\(test\)\]\n(?:pub(?:\(\w+\))? )?mod \w+ \{/m)[0]!;
  return code.split(/\n(?=\s*(?:export )?(?:pub(?:\(\w+\))? )?(?:async )?(?:fn|function) )/).flatMap((part) => {
    const held = [...part.matchAll(/\b(?:const|let)(?: mut)? (\w+)[^=;]*=([^;]*);/g)].filter((m) => NAMES_A_KEY.test(m[2]!)).map((m) => m[1]!);
    const names = held.length ? new RegExp(`\\b(${held.join("|")})\\b`) : null;
    return part.split(";").flatMap((s) => {
      const at = s.search(CHANGES);
      const rest = s.slice(Math.max(at, 0));
      return at >= 0 && (NAMES_A_KEY.test(rest) || names?.test(rest)) ? [s.trim()] : [];
    });
  });
}

test("only the door of each program adds, replaces or removes a key file", async () => {
  const files = [...new Glob("src/**/*.ts").scanSync(ROOT), ...new Glob("rust/*/src/**/*.rs").scanSync(ROOT)].map((f) => f.replaceAll("\\", "/"));
  const own = files.filter((f) => !/tests?\.rs$|_tests\//.test(f) && !DOORS.includes(f));
  expect(own.length).toBeGreaterThan(100);
  const found = own.flatMap((f) => changesKeys(readFileSync(join(ROOT, f), "utf8")).map((s) => `${f}: ${s.slice(0, 160)}`));
  expect(found).toEqual([]);
});

test("the check sees a key file that is changed directly, by a variable or as a folder", () => {
  for (const code of [
    'rmSync(join(identityDir(roomId), "ash.json"));',
    'const path = join(home(), "identities", name); if (old) writePrivate(path, text);',
    "std::fs::remove_file(identity_path(home, room, name));",
    'let dir = home.join("identities"); files.dir(&dir);',
  ])
    expect(changesKeys(code)).not.toEqual([]);
  for (const door of DOORS) expect(changesKeys(readFileSync(join(ROOT, door), "utf8"))).not.toEqual([]);
  expect(changesKeys("const text = readFileSync(join(identityDir(roomId), f)); rmSync(cursorPath(alias));")).toEqual([]);
});
