import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { KeysReply, KeysRequest } from "../desktop/src/bridge.ts";
import { FLUSH_MS, keysController, type KeysFrame, type KeysWorker } from "../desktop/src/keys-controller.ts";
import { bunWorker } from "../desktop/src/keys-worker-bun.ts";
import { spawnOwned } from "./owned.ts";

const WORKER = join(import.meta.dir, "..", "desktop", "src", "keys-worker.ts");
const SESSION = "0123456789abcdef0123456789abcdef";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function start() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-keys-worker-"));
  dirs.push(dir);
  const workers: KeysWorker[] = [];
  const frames: KeysFrame[] = [];
  const keys = keysController({
    spawn: () => {
      const w = bunWorker(WORKER);
      workers.push(w);
      return w;
    },
    init: () => ({ type: "init", relay: "https://relay.invalid", dir, seats: [], person: null, mine: [], signedOut: false }),
    answer: (_m, done) => done(),
    trouble: () => {},
    toPage: (f) => void frames.push(f),
    clock: { now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms === FLUSH_MS ? ms : 10), clear: (t) => clearTimeout(t) },
  });
  keys.start();
  return { keys, dir, workers, frames };
}

const nudge = (id: number): KeysRequest => ({ id, op: "nudge" }) as KeysRequest;

test("channels.ts, unchanged, answers a page's request through the Worker, and a flush writes what it holds", async () => {
  const s = start();
  expect(await s.keys.request(SESSION, nudge(1))).toEqual({ id: 1, ok: true, value: null } satisfies KeysReply);
  const bad = await s.keys.request(SESSION, { id: 2, op: "no-such-op" } as unknown as KeysRequest);
  expect(bad.ok).toBe(false);
  const started = performance.now();
  await s.keys.flush();
  expect(performance.now() - started).toBeLessThan(900);
  expect(existsSync(join(s.dir, "kiwi-keys-memory.json"))).toBe(true);
  expect(s.keys.open()).toBe(false);
});

test("a Worker that ends is started again: what was waiting gets the restart error, and the page gets a fresh port and a restart frame", async () => {
  const s = start();
  expect((await s.keys.request(SESSION, nudge(1))).ok).toBe(true);
  s.workers[0]?.kill();
  for (let i = 0; i < 200 && s.frames.length === 0; i++) await Bun.sleep(10);
  expect(s.frames).toEqual([{ session: SESSION, restart: true }]);
  expect(s.workers.length).toBe(2);
  expect(await s.keys.request(SESSION, nudge(2))).toEqual({ id: 2, ok: true, value: null });
  await s.keys.flush();
});

test("a promise that fails with nobody waiting for it is told to the host without what may be a key, and the Worker lives on (T3026)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-keys-worker-"));
  dirs.push(dir);
  const secret = "A1b2C3d4/x".repeat(6);
  writeFileSync(join(dir, "worker.ts"), `import ${JSON.stringify(WORKER)};\nsetTimeout(() => void Promise.reject(new Error("boom with ${secret}")), 50);\n`);
  writeFileSync(
    join(dir, "host.ts"),
    `const w = new Worker(${JSON.stringify(join(dir, "worker.ts"))});
const ended = (last: string): void => {
  console.log(last);
  process.exit(0);
};
w.addEventListener("close", () => ended("closed"));
w.addEventListener("message", (e) => {
  console.log(JSON.stringify(e.data));
  if (e.data.m.type === "trouble") w.postMessage({ to: "host", m: { type: "ping" } });
  if (e.data.m.type === "pong") ended("alive");
});
`,
  );
  const child = spawnOwned([process.execPath, join(dir, "host.ts")], { stdout: "pipe", stderr: "ignore", timeout: 10_000, env: { ...process.env, HOME: dir, KIWI_HOME: dir, CHANNELS_HOME: dir } });
  const said = await new Response(child.stdout).text();
  expect(said).toContain("boom with …");
  expect(said).not.toContain("A1b2C3d4");
  expect(said.trim().split("\n").at(-1)).toBe("alive");
});
