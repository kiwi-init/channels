import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NO_SESSION, ownSession } from "../scripts/footprint-session.ts";

const root = mkdtempSync(join(tmpdir(), "footprint-session-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("without a keyring to start, the footprint's app gets no session at all, and never the person's", async () => {
  const tools = join(root, "some");
  mkdirSync(tools);
  for (const name of ["dbus-daemon", "dbus-send"]) {
    writeFileSync(join(tools, name), "#!/bin/sh\nexit 1\n");
    chmodSync(join(tools, name), 0o755);
  }
  const dir = join(root, "session");
  const session = await ownSession(dir, tools);
  expect({ address: session.address, without: session.without }).toEqual({ address: NO_SESSION, without: ["gnome-keyring-daemon"] });
  expect(existsSync(dir)).toBe(false);
});

test("the footprint hands on no session bus it was started with", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "footprint.ts"), "utf8");
  expect(script).not.toContain('process.env["DBUS_SESSION_BUS_ADDRESS"]');
  expect(script).toContain("DBUS_SESSION_BUS_ADDRESS: session.address");
});
