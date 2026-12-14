import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { COMMAND_MODULES, COMMANDS, commandFor } from "../src/cli/commands.ts";
import { nearest } from "../src/cli/near.ts";
import { spawnOwnedSync } from "./owned.ts";

describe("the CLI's command table", () => {
  test("each command module's commands are exactly the names the table lists for it", async () => {
    for (const load of COMMAND_MODULES) {
      const listed = [...COMMANDS].filter(([, l]) => l === load).map(([name]) => name);
      expect(Object.keys(await load()).sort()).toEqual(listed.sort());
    }
  });

  test("every listed name runs a command, and other names, prototype ones included, run nothing", async () => {
    for (const name of COMMANDS.keys()) expect([name, typeof (await commandFor(name))]).toEqual([name, "function"]);
    for (const name of ["nope", "constructor", "toString", "__proto__", ""]) expect(await commandFor(name)).toBeUndefined();
  });

  test("a command loads only its own module: nothing imports the command modules up front", () => {
    for (const file of ["src/cli/main.ts", "src/cli/commands.ts"]) {
      const source = readFileSync(join(import.meta.dir, "..", file), "utf8");
      expect([file, source.match(/^import [^;]*from "\.\/commands\/[^"]+";/gm)]).toEqual([file, null]);
    }
  });
});

describe("the CLI's entry", () => {
  test("runs main() ungated: import.meta.main is false in the compiled Windows binary, which then did nothing", () => {
    const source = readFileSync(join(import.meta.dir, "../src/cli/main.ts"), "utf8");
    expect(source.match(/import\.meta\.main/g)).toBeNull();
    expect(source.match(/^main\(\)\.catch\(/gm)).toHaveLength(1);
  });
});

describe("a mistyped command (did you mean)", () => {
  const names = [...COMMANDS.keys(), "help", "version"];

  test("a slip of one or two keys names the command, swapped letters included", () => {
    expect(nearest("stauts", names)).toBe("status");
    expect(nearest("sned", names)).toBe("send");
    expect(nearest("lisetn", names)).toBe("listen");
    expect(nearest("Join", names)).toBe("join");
    expect(nearest("hepl", names)).toBe("help");
  });

  test("a word that isn't close to one command, or is as close to two, names none", () => {
    expect(nearest("xyzzy", names)).toBeUndefined();
    expect(nearest("banana", names)).toBeUndefined();
    expect(nearest("ab", ["a", "b"])).toBeUndefined();
  });

  test("kiwi says it and runs nothing", () => {
    const run = spawnOwnedSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "stauts"], { stderr: "pipe", stdout: "pipe" });
    expect(run.exitCode).not.toBe(0);
    expect(run.stdout.toString()).toBe("");
    expect(run.stderr.toString()).toBe('kiwi: unknown command "stauts": did you mean kiwi status? (see: kiwi help)\n');
  });
});
