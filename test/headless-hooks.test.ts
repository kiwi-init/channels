import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginArgv } from "../src/loop/login-argv.ts";
import { spawnOwnedSync } from "./owned.ts";

setDefaultTimeout(60_000);

const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
const homes: string[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

function hook(event: string, env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "kiwi-headless-hook-"));
  homes.push(home);
  const kiwi = join(home, ".kiwi");
  mkdirSync(kiwi);
  writeFileSync(join(kiwi, "config.json"), "{not json");
  const r = spawnOwnedSync([process.execPath, main, "hook", event], {
    cwd: home,
    env: { PATH: process.env.PATH ?? "", HOME: home, KIWI_HOME: kiwi, ...env },
    stdin: new TextEncoder().encode(JSON.stringify({ session_id: "s-1", cwd: home })),
    timeout: 20_000,
  });
  return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString(), touched: existsSync(join(kiwi, "hook-state")) };
}

describe("kiwi's hooks stay out of a headless agent's session", () => {
  test("outside kiwi run, a hook reads this computer's kiwi", () => {
    const r = hook("session-start", {});
    expect(r.said).toContain("hooks are off");
    expect(r.touched).toBe(true);
  });

  for (const event of ["session-start", "prompt", "stop", "listen", "permission"])
    test(`under kiwi run, ${event} does nothing`, () => {
      expect(hook(event, { KIWI_HEADLESS: "1", KIWI_SEAT_TOKEN: "tok", KIWI_CHANNEL: "app", KIWI_AS: "ana" })).toEqual({ code: 0, said: "", touched: false });
    });

  test("a terminal opened from a headless agent doesn't inherit the mark", () => {
    const argv = loginArgv("/bin/zsh", ["claude"]);
    expect(argv.slice(0, argv.indexOf("/bin/zsh"))).toContain("KIWI_HEADLESS");
  });
});
