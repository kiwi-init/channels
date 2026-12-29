import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnOwnedSync } from "./owned.ts";

const ROOT = join(import.meta.dir, "..");

function psCalls(platform: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-no-ps-"));
  try {
    const log = join(dir, "calls");
    const ps = join(dir, "ps");
    writeFileSync(ps, `#!/bin/sh\necho "$2" >> "${log}"\nexit 1\n`);
    chmodSync(ps, 0o755);
    const script = `
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
      const { processStart } = await import(${JSON.stringify(join(ROOT, "src/pid.ts"))});
      const { procArgs, procInfo } = await import(${JSON.stringify(join(ROOT, "src/ancestry.ts"))});
      console.log(JSON.stringify([processStart(process.pid), procInfo(process.pid), procArgs(process.pid)]));
    `;
    const r = spawnOwnedSync([process.execPath, "-e", script], { env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ""}` }, stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    if (platform === "win32") expect(JSON.parse(r.stdout.toString())).toEqual([null, null, null]);
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")("on Windows a process lookup starts no ps: Git's ps.exe opened a terminal window every 3 s", () => {
  expect(psCalls("win32")).toEqual([]);
});

test.skipIf(process.platform !== "darwin")("on a Mac the same lookups do ask ps", () => {
  expect(psCalls("darwin")).toEqual(["lstart=", "ppid=,comm=", "args="]);
});
