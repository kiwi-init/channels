import { describe, expect, test } from "bun:test";
import { hasHelp, helpFor, SHORT_HELP } from "../src/cli/help.ts";
import { COMMANDS, RENAMED } from "../src/cli/commands.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

const known = (word: string): boolean => COMMANDS.has(word);

describe("kiwi help sends you to help that is there", () => {
  test("an old name shows what it is now, and that command's part", () => {
    expect(helpFor("tasks", known)).toBe(`kiwi tasks is now kiwi task\n\n${helpFor("task", known)}`);
    expect(helpFor("unset", known)).toStartWith("kiwi unset is now kiwi memory TOPIC --clear\n\n  kiwi memory ");
    for (const [old, now] of Object.entries(RENAMED)) if (hasHelp(now.split(" ")[0]!, known)) expect([old, helpFor(old, known).startsWith("no help")]).toEqual([old, false]);
  });

  test("a word that is neither a command nor an old name still says there is no help", () => {
    expect(helpFor("constructor", known)).toBe(`no help for "constructor"\n\n${SHORT_HELP}`);
    expect(hasHelp("send", known)).toBe(true);
    expect(hasHelp("claim", known)).toBe(false);
  });

  test("an unknown option names kiwi help COMMAND only when that command has help", async () => {
    const run = async (...args: string[]) => {
      const p = spawnOwned(kiwiCmd(args), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      return { err, code };
    };
    const task = await run("task", "--bogus");
    expect(task.code).toBe(2);
    expect(task.err).toContain("`kiwi help task` lists the options");
    const claim = await run("claim", "--bogus");
    expect(claim.code).toBe(2);
    expect(claim.err).toContain("`kiwi help` lists the options");
  });
});
