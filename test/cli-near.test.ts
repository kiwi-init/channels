import { describe, expect, test } from "bun:test";
import { COMMANDS, nearCommand } from "../src/cli/commands.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

describe("a mistyped kiwi command names the one it was probably meant to be", () => {
  test("swapped, missing and extra letters", () => {
    expect([nearCommand("memroy"), nearCommand("stauts"), nearCommand("tsak"), nearCommand("lsiten"), nearCommand("doctr")]).toEqual(["memory", "status", "task", "listen", "doctor"]);
  });

  test("names nothing when no command is close, or two are as close", () => {
    expect(nearCommand("banana")).toBeNull();
    expect(nearCommand("x")).toBeNull();
    expect(nearCommand("ab", ["abc", "abd"])).toBeNull();
  });

  test("every command it could name is a real one", () => {
    for (const name of COMMANDS.keys()) if (name.length >= 3) expect(nearCommand(name)).toBe(name);
  });

  test("the CLI says it and still exits without running anything", async () => {
    const p = spawnOwned(kiwiCmd(["memroy"]), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect(err.trim()).toBe('kiwi: unknown command "memroy": did you mean kiwi memory? (see: kiwi help)');
    expect(code).not.toBe(0);
  });
});
