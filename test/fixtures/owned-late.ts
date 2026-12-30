import { test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { RUN_ENV } from "../../scripts/ci-owned.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a worker that ignores the stop and keeps making folders", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {});
  setInterval(() => mkdirSync(join(tmpdir(), "late"), { recursive: true }), 20);
  writeFileSync(process.env.OWNED_REPORT ?? "", JSON.stringify({ worker: process.pid, coordinator: process.ppid, run: process.env[RUN_ENV] }));
  await Bun.sleep(600_000);
}, 600_000);
