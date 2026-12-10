import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geminiArgv, geminiIdle, geminiSession } from "../src/loop/gemini.ts";
import { recipeFor } from "../src/loop/recipes.ts";

const home = mkdtempSync(join(tmpdir(), "kiwi-gemini-"));
const env = { GEMINI_CLI_HOME: home };
afterAll(() => rmSync(home, { recursive: true, force: true }));

function chat(project: string, name: string, lines: unknown[]): string {
  const dir = join(home, ".gemini", "tmp", project, "chats");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

describe("kiwi loop starts Gemini CLI with its first prompt and keeps it interactive", () => {
  test("model and prompt go on the command line, the prompt with -i", () => {
    expect(geminiArgv({ bin: "gemini", model: "gemini-3.1-pro", prompt: "do T7" })).toEqual(["gemini", "-m", "gemini-3.1-pro", "-i", "do T7"]);
    expect(geminiArgv({ bin: "gemini", prompt: "do T7" })).toEqual(["gemini", "-i", "do T7"]);
  });

  test("it is one of the loop's harnesses, with its hooks and no effort flag", () => {
    const r = recipeFor("gemini");
    expect(r.label).toBe("Gemini CLI");
    expect(r.takesEffort).toBe(false);
    expect(r.takesModel).toBe(true);
  });
});

describe("the loop finds the session it launched by the nonce in the chat file", () => {
  test("a fresh chat holding the nonce is ours, with the session id from its header", () => {
    const since = Date.now();
    chat("other", "session-2026-12-07T10-00-aaaaaaaa.jsonl", [
      { sessionId: "aaaaaaaa-old", projectHash: "x" },
      { type: "user", content: "something else" },
    ]);
    const file = chat("abc123", "session-2026-12-07T10-01-bbbbbbbb.jsonl", [
      { sessionId: "bbbbbbbb-1111-2222-3333-444444444444", projectHash: "abc123" },
      { type: "user", content: "(Kiwi loop launch n0nce)" },
    ]);
    expect(geminiSession("n0nce", since, env)).toEqual({ session: "bbbbbbbb-1111-2222-3333-444444444444", file });
  });

  test("a chat older than the launch is never taken", () => {
    const file = chat("old", "session-2026-12-01T10-00-cccccccc.jsonl", [{ sessionId: "cccccccc-x" }, { type: "user", content: "(Kiwi loop launch oldnonce)" }]);
    const past = (Date.now() - 3_600_000) / 1000;
    utimesSync(file, past, past);
    expect(geminiSession("oldnonce", Date.now(), env)).toBeNull();
  });
});

describe("idle is the last turn ending in a Gemini answer with every tool call settled", () => {
  test("a user line last means it is working", () => {
    const file = chat("idle", "session-a.jsonl", [{ sessionId: "s" }, { type: "user", content: "go" }]);
    expect(geminiIdle(file).idle).toBe(false);
  });

  test("an answer with a tool still running is working", () => {
    const file = chat("idle", "session-b.jsonl", [{ type: "user" }, { type: "gemini", toolCalls: [{ status: "executing" }] }]);
    expect(geminiIdle(file).idle).toBe(false);
  });

  test("an answer with settled tools is idle, and other lines are skipped", () => {
    const file = chat("idle", "session-c.jsonl", [{ type: "user" }, { type: "gemini", toolCalls: [{ status: "success" }, { status: "error" }] }, { $set: { lastUpdated: "now" } }]);
    expect(geminiIdle(file).idle).toBe(true);
  });
});
