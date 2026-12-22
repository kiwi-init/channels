import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readHarnessRow, type HarnessRow } from "@kiwi/core/harnesses.ts";
import { CLAUDE_KIT, effortsFor, pickFrom, readKit, type Kit } from "@kiwi/core/kits.ts";
import { versionIn } from "@kiwi/core/harnesses.ts";
import { codexKit, kitFromSession, kitsFor, versionOf } from "../src/headless/kits.ts";

const AGY_SESSION = {
  sessionId: "s-1",
  configOptions: [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "default", name: "Default" },
      ],
    },
    { id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
  ],
};

const AGY_KIT: Kit = {
  models: [
    { id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  ],
  efforts: [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ],
  model: "gemini-4-neon",
  effort: "high",
  complete: true,
};

const row = (harness: HarnessRow["harness"], path: string | null, version: string | null = "1.0.0"): HarnessRow => ({ harness, path, version, wake: null, why: null });

describe("the catalog of models each harness runs on demand", () => {
  test("an ACP harness's catalog is what its session offers, never a default placeholder", () => {
    expect(kitFromSession(AGY_SESSION)).toEqual(AGY_KIT);
    expect(kitFromSession({ configOptions: [{ category: "model", currentValue: "default", options: [{ value: "default" }, { value: "x/y", name: "Y" }] }] })).toEqual({
      models: [{ id: "x/y", label: "Y" }],
      efforts: [],
      model: "x/y",
      effort: null,
      complete: true,
    });
    expect(kitFromSession({ sessionId: "s" })).toBeNull();
  });

  test("a spawn without a model or effort gets the catalog's; one an ACP harness doesn't list still starts, with a note", () => {
    expect(pickFrom(AGY_KIT, "Antigravity CLI", {})).toEqual({ picked: { model: "gemini-4-neon", effort: "high" } });
    expect(pickFrom(AGY_KIT, "Antigravity CLI", { model: "claude-opus-5-5" })).toEqual({ picked: { model: "claude-opus-5-5", effort: "high" } });
    expect(pickFrom(AGY_KIT, "Antigravity CLI", { model: "gpt-9", effort: "max" })).toEqual({
      picked: { model: "gpt-9", effort: "max" },
      note: "Antigravity CLI doesn't list the model gpt-9 or the effort max: it starts with them anyway, and keeps its own if it refuses",
    });
    expect(pickFrom({ ...AGY_KIT, efforts: [], effort: null }, "OpenCode", { effort: "high" })).toEqual({ picked: { model: "gemini-4-neon", effort: "high" } });
    expect(pickFrom(undefined, "Codex", { model: "anything" })).toEqual({ picked: { model: "anything" } });
  });

  test("Claude Code and Codex catalogs only fill in what's missing: a full model id or another effort passes as given", () => {
    expect(pickFrom(CLAUDE_KIT, "Claude Code", {})).toEqual({ picked: { model: "opus", effort: "high" } });
    expect(pickFrom(CLAUDE_KIT, "Claude Code", { model: "claude-opus-5-5" })).toEqual({ picked: { model: "claude-opus-5-5", effort: "high" } });
    const codex = { models: [{ id: "gpt-6", label: "gpt-6" }], efforts: [], model: "gpt-6", effort: null };
    expect(pickFrom(codex, "Codex", { model: "gpt-6-mini", effort: "high" })).toEqual({ picked: { model: "gpt-6-mini", effort: "high" } });
  });

  test("a catalog read off the wire keeps only well-formed choices", () => {
    expect(readKit(AGY_KIT)).toEqual(AGY_KIT);
    expect(readKit({ ...AGY_KIT, model: "not-listed" })?.model).toBeNull();
    expect(readKit({ ...AGY_KIT, models: [{ id: "$(rm -rf)", label: "x" }] })).toBeNull();
    expect(readHarnessRow({ ...row("agy", "/bin/agy"), kit: AGY_KIT })?.kit).toEqual(AGY_KIT);
    expect(readHarnessRow({ ...row("agy", "/bin/agy"), kit: { models: "nope" } })).not.toHaveProperty("kit");
  });

  test("a model says which efforts it takes, and a row without a catalog says why", () => {
    const kit = {
      ...AGY_KIT,
      models: [
        { id: "a", label: "A", efforts: ["low", 3, "$x"] },
        { id: "b", label: "B" },
      ],
      model: "a",
    };
    const read = readKit(kit);
    expect(read?.models).toEqual([
      { id: "a", label: "A", efforts: ["low"] },
      { id: "b", label: "B" },
    ]);
    expect(read && effortsFor(read, "a").map((e) => e.id)).toEqual(["low"]);
    expect(read && effortsFor(read, "b").map((e) => e.id)).toEqual(["low", "high"]);
    expect(readHarnessRow({ ...row("codex", "/bin/codex"), kitState: "asking" })?.kitState).toBe("asking");
    expect(readHarnessRow({ ...row("codex", "/bin/codex"), kitState: "lost" })).not.toHaveProperty("kitState");
    expect(readHarnessRow({ ...row("agy", "/bin/agy"), kit: AGY_KIT, kitState: "asking" })).not.toHaveProperty("kitState");
  });

  test("codex's catalog is the model its config starts sessions with", () => {
    const home = mkdtempSync(join(tmpdir(), "kiwi-codex-"));
    expect(codexKit({ CODEX_HOME: home })).toBeNull();
    writeFileSync(join(home, "config.toml"), 'model = "gpt-6"\nmodel_reasoning_effort = "high"\n\n[profiles.fast]\nmodel = "gpt-6-mini"\n');
    expect(codexKit({ CODEX_HOME: home })).toEqual({ models: [{ id: "gpt-6", label: "gpt-6" }], efforts: [{ id: "high", label: "High" }], model: "gpt-6", effort: "high" });
  });

  test("an ACP harness is asked once per version and day, and the answer is kept between runs", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    try {
      const asked: string[] = [];
      const probe = async (bin: string) => (asked.push(bin), AGY_KIT);
      const rows = [row("agy", "/bin/agy"), row("opencode", null), row("codex", "/bin/codex")];
      expect((await kitsFor(rows, 1_000, probe)).agy).toEqual(AGY_KIT);
      await kitsFor(rows, 2_000, probe);
      expect(asked).toEqual(["/bin/agy"]);
      await kitsFor([row("agy", "/bin/agy", null)], 3_000, probe);
      await kitsFor([row("agy", "/bin/agy", null)], 3_500, probe);
      expect(asked.length).toBe(2);
      await kitsFor([row("agy", "/bin/agy", "1.1.0")], 4_000, probe);
      await kitsFor([row("agy", "/bin/agy", "1.1.0")], 4_000 + 25 * 60 * 60_000, probe);
      expect(asked.length).toBe(4);
      expect((await kitsFor([], 5_000, probe)).claude).toEqual(CLAUDE_KIT);
    } finally {
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });

  test("a probe that fails is kept for ten minutes, and the daemon answers with what it has instead of waiting", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    try {
      let calls = 0;
      const failing = async () => (calls++, null);
      expect((await kitsFor([row("agy", "/bin/agy")], 1_000, failing)).agy).toBeUndefined();
      await kitsFor([row("agy", "/bin/agy")], 1_000 + 9 * 60_000, failing);
      expect(calls).toBe(1);
      await kitsFor([row("agy", "/bin/agy")], 1_000 + 11 * 60_000, failing);
      expect(calls).toBe(2);

      let finish: (k: typeof AGY_KIT) => void = () => {};
      const slow = () => new Promise<typeof AGY_KIT>((resolve) => (finish = resolve));
      const started = Date.now();
      expect((await kitsFor([row("agy", "/bin/agy", "2.0.0")], 20 * 60_000, slow, false)).agy).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(1_000);
      finish(AGY_KIT);
      await Bun.sleep(10);
      expect((await kitsFor([row("agy", "/bin/agy", "2.0.0")], 21 * 60_000, slow, false)).agy).toEqual(AGY_KIT);
    } finally {
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });

  test("a probe that throws or rejects leaves the harness without a catalog, and never takes the daemon down", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    const loose: unknown[] = [];
    const catcher = (e: unknown) => loose.push(e);
    process.on("unhandledRejection", catcher);
    try {
      const throws = (): Promise<Kit | null> => {
        throw new Error("spawn ENOENT");
      };
      const rejects = async (): Promise<Kit | null> => {
        throw new Error("mkdtemp EACCES");
      };
      expect((await kitsFor([row("agy", "/bin/agy", "3.0.0")], 1_000, throws)).agy).toBeUndefined();
      expect((await kitsFor([row("agy", "/bin/agy", "3.0.1")], 1_000, rejects)).agy).toBeUndefined();
      expect((await kitsFor([row("agy", "/bin/agy", "3.0.2")], 1_000, throws, false)).agy).toBeUndefined();
      expect((await kitsFor([row("agy", "/bin/agy", "3.0.3")], 1_000, rejects, false)).agy).toBeUndefined();
      await Bun.sleep(20);
      expect(loose).toEqual([]);
    } finally {
      process.off("unhandledRejection", catcher);
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });

  test("a binary that won't say its version is asked once, by the file it is, not on every call", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    try {
      const bin = join(process.env.KIWI_HOME, "agy");
      writeFileSync(bin, "#!/bin/sh\n");
      let calls = 0;
      const probe = async () => (calls++, AGY_KIT);
      for (const at of [1_000, 2_000, 3_000, 4_000]) expect((await kitsFor([row("agy", bin, null)], at, probe)).agy).toEqual(AGY_KIT);
      expect(calls).toBe(1);
      writeFileSync(bin, "#!/bin/sh\necho swapped\n");
      await kitsFor([row("agy", bin, null)], 5_000, probe);
      expect(calls).toBe(2);
    } finally {
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });

  test("a re-probe that fails keeps serving the last good catalog, and asks again after ten minutes", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    try {
      let answer: Kit | null = AGY_KIT;
      let calls = 0;
      const probe = async () => (calls++, answer);
      const day = 25 * 60 * 60_000;
      expect((await kitsFor([row("agy", "/bin/agy", "4.0.0")], 1_000, probe)).agy).toEqual(AGY_KIT);
      answer = null;
      expect((await kitsFor([row("agy", "/bin/agy", "4.0.0")], 1_000 + day, probe)).agy).toEqual(AGY_KIT);
      expect((await kitsFor([row("agy", "/bin/agy", "4.0.0")], 1_000 + day + 60_000, probe)).agy).toEqual(AGY_KIT);
      expect((await kitsFor([row("agy", "/bin/agy", "4.0.0")], 1_000 + day + 60_000, probe, false)).agy).toEqual(AGY_KIT);
      expect(calls).toBe(2);
      await kitsFor([row("agy", "/bin/agy", "4.0.0")], 1_000 + day + 11 * 60_000, probe);
      expect(calls).toBe(3);
    } finally {
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });

  test("spawn reads a binary's version the way the harness list does, so they share one cache entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-ver-"));
    for (const said of ["agy 1.2.3+build.5", "opencode 0.9.0-dev-20261201", "grok 1.0.62 (1474f9cbdd91) [stable]"]) {
      const bin = join(dir, "tool");
      writeFileSync(bin, `#!/bin/sh\necho "${said}"\n`);
      chmodSync(bin, 0o755);
      expect(await versionOf(bin)).toBe(versionIn(said));
    }
  });

  test("every ACP harness is asked for its catalog with its own name, so grok gets agent stdio", async () => {
    const was = process.env.KIWI_HOME;
    process.env.KIWI_HOME = mkdtempSync(join(tmpdir(), "kiwi-kits-"));
    try {
      const asked: string[] = [];
      const probe = async (bin: string, harness: string) => (asked.push(`${harness} ${bin}`), AGY_KIT);
      const kits = await kitsFor([row("kimi", "/bin/kimi"), row("grok", "/bin/grok"), row("cursor", "/bin/cursor-agent"), row("mimo", "/bin/mimo")], 1_000, probe);
      expect(asked.sort()).toEqual(["cursor /bin/cursor-agent", "grok /bin/grok", "kimi /bin/kimi", "mimo /bin/mimo"]);
      expect(Object.keys(kits).sort()).toEqual(["claude", "cursor", "grok", "kimi", "mimo"]);
    } finally {
      if (was === undefined) delete process.env.KIWI_HOME;
      else process.env.KIWI_HOME = was;
    }
  });
});
