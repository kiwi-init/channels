import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, updateConfig, withLock } from "../src/config/file.ts";
import { dropKey, identityDir } from "../src/config/identities.ts";
import { processStart } from "../src/pid.ts";

function scratch(): { dir: string; lock: string } {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-config-lock-"));
  return { dir, lock: join(dir, "config.lock") };
}

const DEAD_PID = 2 ** 22 + 4242;

const hourAgo = new Date(Date.now() - 3_600_000);

const stateOf = (pid: number): string => Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)]).stdout.toString();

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
    expect(() => withLock(lock, () => "ran", 300)).toThrow("couldn't lock");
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
