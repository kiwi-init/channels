// The daemon's socket verbs (src/daemon/server.ts): hello names the version, the computer key and its
// pairing; adopt stores the cert; listening names the subscribers; stop quiets the socket.

import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptDaemon, daemonHello, daemonListening, daemonSock, ensureDaemon, loadPairedMachine, startDaemon, stopDaemon, type Daemon } from "../src/daemon.ts";
import { certUntil, nextLink, readDeviceList, rootLink } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey } from "@kiwi/core/identity.ts";
import { saveMachine } from "../src/machine.ts";
import { certifyMachine } from "@kiwi/core/person.ts";
import { VERSION } from "../src/version.ts";

setDefaultTimeout(30_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-daemon-sock-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let daemon: Daemon | undefined;
beforeAll(async () => {
  daemon = await startDaemon();
});
afterAll(async () => {
  await daemon?.stop().catch(() => {});
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

async function untilDown(sock: string): Promise<void> {
  const end = Date.now() + 5_000;
  while (await daemonHello(sock).catch(() => null)) {
    if (Date.now() > end) throw new Error("timed out waiting for the daemon to stop");
    await Bun.sleep(50);
  }
}

describe("the daemon socket", () => {
  test("hello names the version, the computer key and its pairing", async () => {
    const h = await daemonHello();
    expect(h.version).toBe(VERSION);
    expect(typeof h.machine).toBe("string");
    expect(typeof h.mxpk).toBe("string");
    expect(h.certified).toBe(false);
    expect(h.person).toBeNull();
  });

  test("adopt stores the cert, and refuses another computer's", async () => {
    const h0 = await daemonHello();
    const person = await generateIdentity("Ada Lovelace");
    const cert = await certifyMachine(person, { pk: h0.machine!, xpk: h0.mxpk!, label: "sock-test" });
    await adoptDaemon({ cert }, { pk: person.pk, xpk: person.xpk!, name: "Ada Lovelace" });
    const h1 = await daemonHello();
    expect(h1.certified).toBe(true);
    expect(h1.person).toEqual({ pk: person.pk, xpk: person.xpk!, name: "Ada Lovelace" });
    expect(loadPairedMachine()?.cert).toEqual(cert);

    const mallory = await generateIdentity("Mallory");
    const other = await generateIdentity("someone-else");
    const foreign = await certifyMachine(mallory, { pk: other.pk, xpk: other.xpk!, label: "x" });
    await expect(adoptDaemon({ cert: foreign }, { pk: mallory.pk, xpk: mallory.xpk!, name: "M" })).rejects.toThrow(/another computer/);
    const take = await certifyMachine(mallory, { pk: h0.machine!, xpk: h0.mxpk!, label: "takeover" });
    await expect(adoptDaemon({ cert: take }, { pk: mallory.pk, xpk: mallory.xpk!, name: "M" })).rejects.toThrow(/already paired with Ada Lovelace/);
    const paired = loadPairedMachine()!;
    saveMachine({ identity: paired.identity, label: paired.label, relay: paired.relay });
  });

  test("adopt takes a device list that lists this computer, and refuses one that doesn't", async () => {
    const h0 = await daemonHello();
    const person = await withExchangeKey(await generateIdentity("Grace Hopper"));
    const desk = await withExchangeKey(await generateIdentity("desk"));
    const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
    const read = await readDeviceList(root);
    if (!read.ok) throw new Error(read.why);
    const named = { pk: person.pk, xpk: person.xpk!, name: "Grace Hopper" };
    await expect(adoptDaemon({ links: root }, named)).rejects.toThrow(/doesn't list this computer/);
    const links = [
      ...root,
      await nextLink(read.list, desk, { op: "add", device: h0.machine!, dxpk: h0.mxpk!, label: "sock-test", os: "macOS", as: "computer", approve: false, until: certUntil(Date.now()) }),
    ];
    const stranger = await generateIdentity("Mallory");
    await expect(adoptDaemon({ links }, { pk: stranger.pk, xpk: stranger.xpk!, name: "M" })).rejects.toThrow(/another person's/);
    await expect(adoptDaemon({ links: links.map((l, i) => (i === 1 ? { ...l, label: "renamed" } : l)) }, named)).rejects.toThrow(/doesn't check out/);
    await adoptDaemon({ links }, named);
    const h1 = await daemonHello();
    expect(h1.certified).toBe(true);
    expect(h1.person).toEqual(named);
    expect(loadPairedMachine()?.device?.links).toEqual(links);
    const after = await readDeviceList(links);
    if (!after.ok) throw new Error(after.why);
    const renewed = [...links, await nextLink(after.list, desk, { op: "renew", device: h0.machine!, until: certUntil(Date.now()) + 1 })];
    await adoptDaemon({ links: renewed }, named);
    await expect(adoptDaemon({ links }, named)).rejects.toThrow(/newer device list/);
    expect(loadPairedMachine()?.device?.links).toEqual(renewed);
    expect(loadPairedMachine()?.cert).toBeUndefined();
  });

  test("hello re-reads machine.json: no cached pairing", async () => {
    const paired = loadPairedMachine()!;
    // `kiwi login` (or a forget) changed the file out from under the daemon: unlink it.
    saveMachine({ identity: paired.identity, label: paired.label, relay: paired.relay });
    const h = await daemonHello();
    expect(h.machine).toBe(paired.identity.pk);
    expect(h.certified).toBe(false);
    expect(h.person).toBeNull();
  });

  test("two adoptions racing for different people leave one standing", async () => {
    const h0 = await daemonHello();
    const ada = await generateIdentity("Ada Lovelace");
    const grace = await withExchangeKey(await generateIdentity("Grace Hopper"));
    const cert = await certifyMachine(ada, { pk: h0.machine!, xpk: h0.mxpk!, label: "race" });
    const desk = await withExchangeKey(await generateIdentity("desk"));
    const root = [await rootLink(grace, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
    const read = await readDeviceList(root);
    if (!read.ok) throw new Error(read.why);
    const links = [
      ...root,
      await nextLink(read.list, desk, { op: "add", device: h0.machine!, dxpk: h0.mxpk!, label: "race", os: "macOS", as: "computer", approve: false, until: certUntil(Date.now()) }),
    ];
    const results = await Promise.allSettled([
      adoptDaemon({ cert }, { pk: ada.pk, xpk: ada.xpk!, name: "Ada Lovelace" }),
      adoptDaemon({ links }, { pk: grace.pk, xpk: grace.xpk!, name: "Grace Hopper" }),
    ]);
    const settled = results.map((r) => (r.status === "fulfilled" ? "ok" : "rejected"));
    expect(settled.sort()).toEqual(["ok", "rejected"]);
    const standing = loadPairedMachine()!.person?.pk ?? loadPairedMachine()!.device?.person.pk;
    if (!standing) throw new Error("the race left no pairing standing");
    expect([ada.pk, grace.pk]).toContain(standing);
  });

  test("the socket answers only a caller holding the daemon's token", async () => {
    const token = readFileSync(join(home, "daemon.token"), "utf8").trim();
    expect(token.length).toBeGreaterThanOrEqual(32);
    const ask = (frame: Record<string, unknown>): Promise<{ id: number; ok: boolean; error?: string }> =>
      new Promise((resolve, reject) => {
        void (async () => {
          const socket = await Bun.connect({
            unix: daemonSock(),
            socket: {
              data(_s, data) {
                try {
                  const first = new TextDecoder().decode(data).split("\n")[0] ?? "";
                  resolve(JSON.parse(first) as { id: number; ok: boolean; error?: string });
                } catch (err) {
                  reject(err instanceof Error ? err : new Error(String(err)));
                }
              },
              error(_s, e) {
                reject(e instanceof Error ? e : new Error(String(e)));
              },
            },
          });
          socket.write(JSON.stringify(frame) + "\n");
        })().catch((err: unknown) => reject(err instanceof Error ? err : new Error(String(err))));
      });
    await expect(ask({ id: 1, verb: "listening" })).resolves.toEqual({ id: 1, ok: false, error: expect.stringMatching(/token/) });
    await expect(ask({ id: 1, verb: "listening", token: "not-the-one" })).resolves.toEqual({ id: 1, ok: false, error: expect.stringMatching(/token/) });
    await expect(ask({ id: 1, verb: "launch", token: "not-the-one" })).resolves.toEqual({ id: 1, ok: false, error: expect.stringMatching(/token/) });
    await expect(ask({ id: 1, verb: "term", pane: "nope", cols: 80, rows: 24, token })).resolves.toEqual({ id: 1, ok: false, error: expect.stringMatching(/unknown verb "term"/) });
    for (const verb of ["launch", "loop", "folders"])
      await expect(ask({ id: 1, verb, token })).resolves.toEqual({ id: 1, ok: false, error: expect.stringMatching(new RegExp(`unknown verb "${verb}"`)) });
    await expect(ask({ id: 1, verb: "listening", token })).resolves.toMatchObject({ ok: true });
  });

  test("listening is empty, and stop quiets the socket", async () => {
    expect(await daemonListening()).toEqual([]);
    await stopDaemon();
    await untilDown(daemonSock());
    daemon = await startDaemon();
    expect((await daemonHello()).version).toBe(VERSION);
  });

  test("kiwi daemon runs in the foreground: one line, then SIGTERM stops it", async () => {
    const fg = mkdtempSync(join(tmpdir(), "kiwi-daemon-fg-"));
    const sock = join(fg, "daemon.sock");
    let proc: { kill(signal?: string): void; exited: Promise<number>; stdout: ReadableStream<Uint8Array> } | undefined;
    try {
      proc = spawnOwned([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "daemon"], {
        env: { ...process.env, KIWI_HOME: fg },
        stdout: "pipe",
        stderr: "pipe",
      }) as unknown as NonNullable<typeof proc>;
      const reader = proc.stdout.getReader();
      let out = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (value) out += new TextDecoder().decode(value);
        if (out.includes("\n") || done) break;
      }
      reader.releaseLock();
      expect(out.split("\n")[0]).toMatch(new RegExp(`^kiwi daemon ${VERSION.replace(/\./g, "\\.")} on .*daemon\\.sock \\(pid \\d+\\)$`));
      // Ready, not just loud: killing during startup races the runtime's signal handling.
      const end = Date.now() + 5_000;
      while (!(await daemonHello(sock).catch(() => null))) {
        if (Date.now() > end) throw new Error("the foreground daemon never answered");
        await Bun.sleep(25);
      }
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      expect(await daemonHello(sock).catch(() => null)).toBeNull();
    } finally {
      // Never leave the foreground child behind: a failure before the SIGTERM above (or a
      // daemon that ignored it) would otherwise keep running with its KIWI_HOME unlinked.
      try {
        proc?.kill("SIGTERM");
      } catch {
        // Already gone; the socket wait below is what matters.
      }
      if (proc) await Promise.race([proc.exited, Bun.sleep(5_000)]).catch(() => {});
      await stopDaemon(sock).catch(() => {});
      await untilDown(sock).catch(() => {});
      try {
        proc?.kill("SIGKILL");
      } catch {
        // Gone.
      }
      rmSync(fg, { recursive: true, force: true });
    }
  });

  test("startDaemon locks an existing 0755 kiwi home and the socket 0600", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "kiwi-daemon-perms-"));
    writeFileSync(join(dir, "config.json"), "{}\n", { mode: 0o644 });
    chmodSync(dir, 0o755);
    let d: Daemon | undefined;
    try {
      d = await startDaemon(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(daemonSock(dir)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "daemon.token")).mode & 0o777).toBe(0o600);
    } finally {
      await d?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startDaemon does not chmod a user-supplied dir that is not a kiwi home", async () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "kiwi-daemon-foreign-"));
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "notes.txt"), "hi", { mode: 0o644 });
    let d: Daemon | undefined;
    try {
      d = await startDaemon(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o755);
      expect(statSync(daemonSock(dir)).mode & 0o777).toBe(0o600);
    } finally {
      await d?.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ensureDaemon starts a daemon in the background when none answers", async () => {
    const bg = mkdtempSync(join(tmpdir(), "kiwi-daemon-bg-"));
    const sock = daemonSock(bg);
    try {
      const hello = await ensureDaemon(bg, [process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "daemon"]);
      expect(hello.version).toBe(VERSION);
      expect(typeof hello.machine).toBe("string");
      await stopDaemon(sock);
      await untilDown(sock);
    } finally {
      // The background daemon is detached (no handle): stopping it is the only cleanup.
      await stopDaemon(sock).catch(() => {});
      await untilDown(sock).catch(() => {});
      rmSync(bg, { recursive: true, force: true });
    }
  });

  test("ensureDaemon on a fresh computer makes Kiwi's home first instead of crashing on a spawn into a missing folder", async () => {
    const parent = mkdtempSync(join(tmpdir(), "kiwi-daemon-fresh-"));
    const fresh = join(parent, ".kiwi");
    const sock = daemonSock(fresh);
    try {
      const hello = await ensureDaemon(fresh, [process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "daemon"]);
      expect(hello.version).toBe(VERSION);
      expect(statSync(fresh).mode & 0o777).toBe(0o700);
      await stopDaemon(sock);
      await untilDown(sock);
    } finally {
      // The background daemon is detached (no handle): stopping it is the only cleanup.
      await stopDaemon(sock).catch(() => {});
      await untilDown(sock).catch(() => {});
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
