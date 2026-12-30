import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changing, loadConfig, updateConfig, withLock } from "../src/config/file.ts";
import { dropKey, identityDir } from "../src/config/identities.ts";
import { cursorPath } from "../src/config/cursors.ts";
import { dropChannel, dropMember } from "../src/config/wipe.ts";
import { processStart } from "../src/pid.ts";

function scratch(): { dir: string; lock: string } {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-config-lock-"));
  return { dir, lock: join(dir, "config.lock") };
}

const DEAD_PID = 2 ** 22 + 4242;

const hourAgo = new Date(Date.now() - 3_600_000);

const stateOf = (pid: number): string => spawnOwnedSync(["ps", "-o", "state=", "-p", String(pid)]).stdout.toString();

async function inHome(run: (home: string) => void | Promise<void>): Promise<void> {
  const before = process.env.KIWI_HOME;
  const { dir } = scratch();
  process.env.KIWI_HOME = dir;
  try {
    await run(dir);
  } finally {
    if (before === undefined) delete process.env.KIWI_HOME;
    else process.env.KIWI_HOME = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a lock left by a process that's gone is taken at once, not after waiting", () => {
  const { dir, lock } = scratch();
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${DEAD_PID}:left-behind`);
    const t0 = performance.now();
    expect(withLock(lock, () => "ran")).toBe("ran");
    expect(performance.now() - t0).toBeLessThan(500);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock a live process holds is waited for, not stolen", () => {
  const { dir, lock } = scratch();
  const holder = spawnOwned(["sleep", "30"]);
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${holder.pid}:holding`);
    expect(() => withLock(lock, () => "ran", 300)).toThrow(new RegExp(`couldn't lock .*: process ${holder.pid} has held it for \\d+ s$`));
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(`${holder.pid}:holding`);
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an old lock is trusted only while its process is the one that took it", () => {
  const { dir, lock } = scratch();
  const holder = spawnOwned(["sleep", "30"]);
  const start = processStart(holder.pid);
  const left = (owner: string) => {
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), owner);
    utimesSync(lock, hourAgo, hourAgo);
  };
  try {
    expect(start).toBeTruthy();
    left(`${holder.pid}:holding:${start}`);
    expect(() => withLock(lock, () => "ran", 300)).toThrow(new RegExp(`process ${holder.pid} \\(sleep\\) has held it for 60 min. It is free again when that process ends`));
    left(`${DEAD_PID}:holding@elsewhere:${start}`);
    utimesSync(lock, new Date(), new Date());
    expect(() => withLock(lock, () => "ran", 300)).toThrow("a process in another container or system has held it");
    for (const owner of [`${holder.pid}:holding@elsewhere:${start}`, `${holder.pid}:holding:another start`, `${holder.pid}:holding`, `${DEAD_PID}:holding:${start}`]) {
      left(owner);
      expect(withLock(lock, () => "ran", 300)).toBe("ran");
    }
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a process that ended but was never cleared away holds no lock", async () => {
  const { dir, lock } = scratch();
  const parent = spawnOwned(["sh", "-c", "sleep 0.2 & echo $!; exec sleep 30"], { stdout: "pipe" });
  try {
    const { value } = await parent.stdout.getReader().read();
    const pid = Number(new TextDecoder().decode(value));
    while (!stateOf(pid).trim().startsWith("Z")) await Bun.sleep(20);
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${pid}:holding:${processStart(pid)}`);
    utimesSync(lock, hourAgo, hourAgo);
    expect(withLock(lock, () => "ran", 300)).toBe("ran");
  } finally {
    parent.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one command at a time takes an abandoned lock over, and one that died doing it blocks nobody for good", () => {
  const { dir, lock } = scratch();
  const turn = `${lock}.taking`;
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${DEAD_PID}:left-behind`);
    mkdirSync(turn);
    expect(() => withLock(lock, () => "ran", 200)).toThrow("couldn't lock");
    expect([existsSync(lock), existsSync(turn)]).toEqual([true, true]);
    utimesSync(turn, hourAgo, hourAgo);
    expect(withLock(lock, () => "ran", 300)).toBe("ran");
    expect([existsSync(lock), existsSync(turn)]).toEqual([false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("commands that find the same abandoned lock at once change the file one after the other", async () => {
  const { dir, lock } = scratch();
  const count = join(dir, "count");
  const go = join(dir, "go");
  const script = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { withLock } from ${JSON.stringify(join(import.meta.dir, "../src/config/file.ts"))};
    while (!existsSync(${JSON.stringify(go)})) Bun.sleepSync(1);
    withLock(${JSON.stringify(lock)}, () => {
      const n = Number(readFileSync(${JSON.stringify(count)}, "utf8"));
      Bun.sleepSync(20);
      writeFileSync(${JSON.stringify(count)}, String(n + 1));
    });`;
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${DEAD_PID}:left-behind`);
    writeFileSync(count, "0");
    const all = Array.from({ length: 6 }, () => spawnOwned([process.execPath, "-e", script], { stdout: "ignore", stderr: "inherit" }));
    writeFileSync(go, "");
    expect(await Promise.all(all.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(readFileSync(count, "utf8")).toBe("6");
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a lock dated more than a day ahead is from before the clock was set back, and one dated up to a day ahead waits like a fresh one", () => {
  const { dir, lock } = scratch();
  const holder = spawnOwned(["sleep", "30"]);
  const taken = new Date(1_800_000_000_000);
  const day = 86_400_000;
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const left = (owner: string) => {
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), owner);
    utimesSync(lock, taken, taken);
  };
  try {
    for (const owner of ["", `${holder.pid}:holding`, `${holder.pid}:holding@elsewhere:boot`]) {
      left(owner);
      for (const ahead of [1, 60_000, day - 1, day]) {
        now = taken.getTime() - ahead;
        expect(() => withLock(lock, () => "ran", 50)).toThrow("couldn't lock");
      }
      now = taken.getTime() - day - 1;
      expect(withLock(lock, () => "ran", 300)).toBe("ran");
    }
    left(`${holder.pid}:holding:${processStart(holder.pid)}`);
    expect(() => withLock(lock, () => "ran", 100)).toThrow("has held it since before the clock was set back. It is free again when that process ends");
  } finally {
    clock.mockRestore();
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a lock whose owner can't be written is given up at once, and leaves nothing behind", () => {
  const longest = process.platform === "darwin" ? 1024 : 4096;
  const { dir } = scratch();
  let deep = dir;
  while (deep.length < longest - 300) deep = join(deep, "d".repeat(200));
  const lock = join(deep, "l".repeat(longest - 4 - deep.length - 1));
  try {
    mkdirSync(deep, { recursive: true });
    const from = performance.now();
    expect(() => withLock(lock, () => "ran")).toThrow("its owner file can't be written");
    expect(performance.now() - from).toBeLessThan(2_000);
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a clock set back while a command waits doesn't make it wait longer", () => {
  const { dir, lock } = scratch();
  const now = Date.now();
  let asked = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now - (asked++ ? 3_600_000 : 0));
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${process.pid}:holding:${processStart(process.pid)}`);
    const from = performance.now();
    expect(() => withLock(lock, () => "ran", 100)).toThrow("couldn't lock");
    expect(performance.now() - from).toBeLessThan(5_000);
  } finally {
    clock.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only digits are a process number, so any other owner is unreadable and goes after 2 s", () => {
  const { dir, lock } = scratch();
  try {
    const at = new Date(Date.now() - 5_000);
    for (const [number, taken] of [
      [`${process.pid}`, false],
      [`000${process.pid}`, false],
      [`${process.pid}\n`, true],
      [`${process.pid}\r\n`, true],
      ["00", true],
      [`${process.pid}e0`, true],
      [`+${process.pid}`, true],
      [` ${process.pid}`, true],
      [`0x${process.pid.toString(16)}`, true],
      ["4294967296", true],
    ] as const) {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), `${number}:x`);
      utimesSync(lock, at, at);
      if (taken) expect(withLock(lock, () => "ran", 100)).toBe("ran");
      else expect(() => withLock(lock, () => "ran", 100)).toThrow("couldn't lock");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock notes when this process started", () => {
  const { dir, lock } = scratch();
  try {
    const noted = withLock(lock, () => readFileSync(join(lock, "owner"), "utf8"));
    expect(noted).toMatch(new RegExp(`^${process.pid}:[0-9a-f-]+@\\w+:.`));
    expect(noted.split(":").slice(2).join(":")).toBe(processStart(process.pid) ?? "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a holder whose lock was taken over leaves the new holder's lock in place", () => {
  const { dir, lock } = scratch();
  try {
    withLock(lock, () => {
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), `${process.pid}:someone-else`);
    });
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(`${process.pid}:someone-else`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a command that was paused can't overwrite what another one saved, and says which key files it had changed", () =>
  inHome((home) => {
    const theirs = { channels: {}, default: "theirs" };
    const lock = join(home, "config.lock");
    const takenOver = () => {
      writeFileSync(join(lock, "owner"), `${process.pid}:someone-else`);
      writeFileSync(join(home, "config.json"), JSON.stringify(theirs));
    };
    const fileOf = (name: string) => join(identityDir("r1"), `${name}.json`);
    mkdirSync(identityDir("r1"), { recursive: true });
    for (const name of ["ash", "finch"]) writeFileSync(fileOf(name), JSON.stringify({ name, pk: `${name}-pk`, sk: `${name}-sk` }));
    const drop = (name: string) => dropKey({ channels: {} }, name, { roomId: "r1", pk: `${name}-pk` });
    let said = "";
    try {
      updateConfig((cfg) => {
        cfg.default = "mine";
        drop("ash");
        takenOver();
        drop("finch");
      });
    } catch (err) {
      said = String(err);
    }
    expect(said).toContain("config.json was not saved, because another command took");
    expect(said).toEndWith(`Already changed before that: ${fileOf("ash")}`);
    expect([existsSync(fileOf("ash")), existsSync(fileOf("finch"))]).toEqual([false, true]);
    rmSync(lock, { recursive: true, force: true });
    expect(() => updateConfig(takenOver)).toThrow(/try again$/);
    expect(loadConfig()).toEqual(theirs);
  }));

test("a removal whose lock was taken over leaves the rest of the channel, and says what is gone", () =>
  inHome((home) => {
    const key = join(identityDir("r1"), "ash.json");
    const other = join(identityDir("r2"), "ash.json");
    const cursor = cursorPath("one", "ash");
    mkdirSync(identityDir("r1"), { recursive: true });
    mkdirSync(join(cursor, ".."), { recursive: true });
    writeFileSync(key, JSON.stringify({ name: "ash", pk: "ash-pk", sk: "ash-sk" }));
    writeFileSync(cursor, "1");
    const entry = (roomId: string, ownerPk: string) => ({ roomId, ownerPk, relay: "http://127.0.0.1:1", code: "c", readKey: "k" });
    writeFileSync(join(home, "config.json"), JSON.stringify({ channels: { one: entry("r1", "boss"), two: entry("r2", "ash-pk") } }));
    let said = "";
    try {
      updateConfig((cfg) => {
        Object.defineProperty(cfg, "default", {
          configurable: true,
          get: () => void writeFileSync(join(home, "config.lock", "owner"), `${process.pid}:someone-else`),
        });
        dropChannel(cfg, "one", "r1");
      });
    } catch (err) {
      said = String(err);
    }
    expect(said).toEndWith(`Already changed before that: ${other}, ${key}`);
    expect([existsSync(key), existsSync(other), existsSync(cursor)]).toEqual([false, true, true]);
    expect(Object.keys(loadConfig().channels)).toEqual(["one", "two"]);
  }));

test("a lock lost between two key copies is reported with the copy that was made", () =>
  inHome((home) => {
    const fileOf = (room: string) => join(identityDir(room), "ash.json");
    mkdirSync(identityDir("r1"), { recursive: true });
    writeFileSync(fileOf("r1"), JSON.stringify({ name: "ash", pk: "ash-pk", sk: "ash-sk" }));
    const entry = (roomId: string) => ({ roomId, ownerPk: "ash-pk", relay: "http://127.0.0.1:1", code: "c", readKey: "k" });
    writeFileSync(join(home, "config.json"), JSON.stringify({ channels: { two: entry("r2"), three: entry("r3") } }));
    const written = spyOn(JSON, "stringify").mockImplementationOnce(() => {
      writeFileSync(join(home, "config.lock", "owner"), `${process.pid}:someone-else`);
      return '{"name":"ash","pk":"ash-pk","sk":"ash-sk"}';
    });
    let said = "";
    try {
      updateConfig((cfg) => void dropKey(cfg, "ash", { roomId: "r1", pk: "ash-pk" }));
    } catch (err) {
      said = String(err);
    } finally {
      written.mockRestore();
    }
    expect(said).toContain("config.json was not saved, because another command took");
    expect(said).toEndWith(`Already changed before that: ${fileOf("r2")}`);
    expect(["r1", "r2", "r3"].map((room) => existsSync(fileOf(room)))).toEqual([true, true, false]);
  }));

test("forgetting a member removes no folder where its cursor file should be", () =>
  inHome((home) => {
    const cursor = cursorPath("one", "ash");
    mkdirSync(cursor, { recursive: true });
    writeFileSync(join(cursor, "kept"), "1");
    writeFileSync(join(home, "config.json"), JSON.stringify({ channels: { one: { roomId: "r1", ownerPk: "boss", relay: "http://127.0.0.1:1", code: "c" } } }));
    expect(() => updateConfig((cfg) => void dropMember(cfg, "one", "ash", { roomId: "r1", pk: "ash-pk" }))).toThrow();
    expect(existsSync(join(cursor, "kept"))).toBe(true);
  }));

test("a change that failed is not reported as made", () =>
  inHome((home) => {
    const fail = () => {
      throw new Error("disk");
    };
    expect(() =>
      updateConfig(() => {
        expect(() => changing("a key", fail)).toThrow("disk");
        writeFileSync(join(home, "config.lock", "owner"), `${process.pid}:someone-else`);
      }),
    ).toThrow(/try again$/);
  }));

test.skipIf(process.platform === "win32")(
  "a command paused for longer than 30 s keeps its lock, against either program, and saves when it goes on",
  () =>
    inHome(async (home) => {
      const lock = join(home, "config.lock");
      writeFileSync(join(home, "config.json"), JSON.stringify({ channels: {}, aside: { x: { roomId: "r1", relay: "http://127.0.0.1:1", ownerPk: "boss" } } }));
      const script = `import { updateConfig } from ${JSON.stringify(join(import.meta.dir, "../src/config/file.ts"))}; updateConfig((c) => { process.kill(process.pid, "SIGSTOP"); c.default = "kept"; });`;
      const paused = spawnOwned([process.execPath, "-e", script], { env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home }, stdout: "ignore", stderr: "inherit" });
      try {
        while (!existsSync(join(lock, "owner")) || !stateOf(paused.pid).trim().startsWith("T")) await Bun.sleep(20);
        utimesSync(lock, hourAgo, hourAgo);
        const other = spawnOwned(kiwiCmd(["channel", "restore", "x"]), {
          cwd: home,
          env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home, KIWI_NO_HOOKS: "1" },
          stdout: "ignore",
          stderr: "pipe",
        });
        const said = await new Response(other.stderr).text();
        expect(await other.exited).toBe(1);
        expect(said).toContain(`process ${paused.pid} (`);
        expect(said).toContain("has held it for 60 min");
        process.kill(paused.pid, "SIGCONT");
        expect(await paused.exited).toBe(0);
        expect(loadConfig()).toMatchObject({ channels: {}, default: "kept", aside: { x: { roomId: "r1" } } });
        expect(existsSync(lock)).toBe(false);
      } finally {
        paused.kill("SIGKILL");
      }
    }),
  30_000,
);
