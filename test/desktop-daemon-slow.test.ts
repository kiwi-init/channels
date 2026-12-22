import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { daemonSocketPath } from "../desktop/src/daemon-client.ts";
import { daemonCalls } from "../desktop/src/ipc/daemon.ts";
import { storeDeviceHost } from "../desktop/src/ipc/devices.ts";
import { machineCalls } from "../desktop/src/ipc/machines.ts";
import { store } from "../desktop/src/store.ts";

const HELLO = { id: 1, ok: true, version: "2026.12.7", machine: "m", mxpk: "x", certified: false, person: null };
const OWN = { label: "laptop", os: "linux", machinePk: "m", machineXpk: "x", personPk: "p", at: 0, own: true };

const servers: net.Server[] = [];
const wasHome = process.env["KIWI_HOME"];
const wasComputers = store.computers;
let home = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-slow-"));
  process.env["KIWI_HOME"] = home;
  store.computers = [OWN];
});

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  fs.rmSync(home, { recursive: true, force: true });
  if (wasHome === undefined) delete process.env["KIWI_HOME"];
  else process.env["KIWI_HOME"] = wasHome;
  store.computers = wasComputers;
});

async function daemon(answer: (conn: net.Socket) => void): Promise<void> {
  const server = net.createServer((conn) => conn.once("data", () => answer(conn)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(daemonSocketPath(home), resolve));
}

const says = (reply: object) => (conn: net.Socket) => void conn.end(`${JSON.stringify(reply)}\n`);
const status = () => daemonCalls(storeDeviceHost()).daemonStatus();
const ownOnline = async () => (await machineCalls().machines()).map((m) => m.online);

test.skipIf(process.platform === "win32")(
  "a daemon that takes the connection and doesn't answer in time is slow, not stopped",
  async () => {
    await daemon(() => {});
    expect(await status()).toEqual({ kind: "slow", running: true });
  },
  10_000,
);

test.skipIf(process.platform === "win32")("a slow daemon leaves this computer's online unknown, not offline", async () => {
  await daemon((conn) => conn.destroy());
  expect(await status()).toEqual({ kind: "slow", running: true });
  expect(await ownOnline()).toEqual([null]);
});

test("with no socket and no lock holder the daemon is stopped, and this computer is offline", async () => {
  expect(await status()).toEqual({ kind: "stopped", running: false });
  expect(await ownOnline()).toEqual([false]);
});

test("a live lock holder whose socket isn't there yet is slow, as the keeper sees it", async () => {
  fs.writeFileSync(path.join(home, "daemon.lock"), String(process.pid));
  expect(await status()).toEqual({ kind: "slow", running: true });
});

test.skipIf(process.platform === "win32")("a daemon that replies without a usable hello still counts as stopped", async () => {
  await daemon(says({ id: 1, ok: false, error: "bad token" }));
  expect(await status()).toEqual({ kind: "stopped", running: false });
});

test.skipIf(process.platform === "win32")("a daemon that answers is running, with its version", async () => {
  await daemon(says(HELLO));
  expect(await status()).toEqual({ kind: "running", running: true, version: "2026.12.7", machinePk: "m", pairedPerson: null });
  expect(await ownOnline()).toEqual([true]);
});

test("harnesses that can't be asked for are a failure, not an empty list", async () => {
  await expect(machineCalls().harnesses()).rejects.toThrow();
});

test.skipIf(process.platform === "win32")("a daemon that answers with no harnesses gives an empty list, not a failure", async () => {
  await daemon(says({ id: 1, ok: true, harnesses: [] }));
  expect(await machineCalls().harnesses()).toEqual([]);
});

test("a computer list that can't be made is a failure, not an empty list", async () => {
  store.computers = [OWN, { ...OWN, machinePk: "studio", own: false }];
  await expect(machineCalls().machines()).rejects.toThrow("make your person key first");
});
