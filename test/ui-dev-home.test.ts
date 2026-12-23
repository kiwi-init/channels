import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnOwned } from "./owned.ts";

const UI = resolve(import.meta.dir, "../ui");
const made: string[] = [];
const running: { kill(): void; exited: Promise<number> }[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) {
    server.kill();
    await server.exited;
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function devServer(extra: (user: string) => Record<string, string>) {
  const user = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-ui-dev-")));
  made.push(user);
  const real = join(user, ".kiwi");
  mkdirSync(real);
  for (const file of ["config.json", "machine.json"]) writeFileSync(join(real, file), "{}");
  const calls = join(user, "calls");
  const fake = join(user, "fake-kiwi");
  writeFileSync(fake, `#!/bin/sh\necho "$KIWI_HOME|$CHANNELS_HOME|$KIWI_AS|$CHANNELS_SEAT_TOKEN|$KIWI_NO_HOOKS|$*" >> '${calls}'\necho '[]'\n`);
  chmodSync(fake, 0o755);
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: user,
    NO_COLOR: "1",
    KIWI_BIN: fake,
    KIWI_HOME: real,
    CHANNELS_HOME: real,
    KIWI_AS: "real-agent",
    CHANNELS_SEAT_TOKEN: "real-token",
    ...extra(user),
  };
  const server = spawnOwned([process.execPath, join(UI, "node_modules/vite/bin/vite.js"), "--port", "0", "--host", "127.0.0.1"], { cwd: UI, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  running.push(server);
  if (!(server.stdout instanceof ReadableStream)) throw new Error("the dev server has no output");
  const reader = server.stdout.getReader();
  const decoder = new TextDecoder();
  let said = "";
  let origin: string | undefined;
  while (!origin) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the dev server stopped: ${said}${existsSync(calls) ? readFileSync(calls, "utf8") : "without running kiwi"}`);
    said += decoder.decode(value);
    origin = /http:\/\/127\.0\.0\.1:\d+(?=\/)/.exec(said)?.[0];
  }
  reader.releaseLock();
  return { user, real, said, origin, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []) };
}

test.skipIf(process.platform === "win32")(
  "the ui dev server runs no kiwi on start, and every later one in its own scratch home",
  async () => {
    const dev = await devServer(() => ({}));
    const scratch = /scratch home (\S+);/.exec(dev.said)?.[1] ?? "";
    expect(scratch).toStartWith(join(dev.user, ".cache", "kiwi-ui-dev"));
    expect((await fetch(`${dev.origin}/?demo&v2=1`)).status).toBe(200);
    await Bun.sleep(500);
    expect(dev.calls()).toEqual([]);

    expect((await fetch(`${dev.origin}/__kiwi/harnesses`, { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
    const post = (path: string, body: object) =>
      fetch(`${dev.origin}/__kiwi/${path}`, { method: "POST", headers: { origin: dev.origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    const seat = { code: "mc2-test", handle: "clever-fox" };
    await post("stop", seat);
    await post("switch", { ...seat, harness: "claude" });
    await post("spawn", { ...seat, folder: dev.user, invite: "invite", harness: "claude", nick: "Fox", relay: dev.origin });
    const calls = dev.calls().map((call) => call.split("|"));
    expect(calls.map((call) => call[5]?.split(" ").slice(0, 2).join(" "))).toEqual(["harnesses --json", "run --stop", "run --switch", "spawn --code"]);
    expect(calls.map((call) => call.slice(0, 5))).toEqual(calls.map(() => [scratch, scratch, "", "", "1"]));
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "KIWI_DEV_HOME uses that home and starts its agents again",
  async () => {
    const dev = await devServer((user) => ({ KIWI_DEV_HOME: join(user, ".kiwi") }));
    expect(dev.said).toContain(`using ${dev.real}, as KIWI_DEV_HOME asks`);
    const until = Date.now() + 10_000;
    while (!dev.calls().length && Date.now() < until) await Bun.sleep(50);
    expect(dev.calls()).toEqual([`${dev.real}|${dev.real}|real-agent|real-token||run --revive`]);
  },
  60_000,
);

const WRONG: { what: string; asked: (user: string) => string }[] = [
  { what: "the person's own home folder", asked: () => "~" },
  { what: "the root folder", asked: () => "/" },
  { what: "a relative path", asked: () => ".." },
  { what: "a folder that isn't a Kiwi home", asked: (user) => join(user, "photos") },
  { what: "a folder that isn't there", asked: () => "~/.kiwii" },
  { what: "a folder that holds only a config.json", asked: (user) => join(user, "tool") },
];

test.skipIf(process.platform === "win32").each(WRONG)(
  "KIWI_DEV_HOME set to $what stops the dev server before it runs kiwi",
  async ({ asked }) => {
    const wrong = devServer((user) => {
      for (const dir of ["photos", "tool"]) mkdirSync(join(user, dir));
      writeFileSync(join(user, "tool", "config.json"), "{}");
      return { KIWI_DEV_HOME: asked(user) };
    });
    await expect(wrong).rejects.toThrow("without running kiwi");
    expect(await running.at(-1)?.exited).not.toBe(0);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "KIWI_DEV_HOME refuses the person's own home folder even when it looks like a Kiwi home",
  async () => {
    const wrong = devServer((user) => {
      for (const file of ["config.json", "machine.json"]) writeFileSync(join(user, file), "{}");
      return { KIWI_DEV_HOME: user };
    });
    await expect(wrong).rejects.toThrow("without running kiwi");
  },
  60_000,
);
