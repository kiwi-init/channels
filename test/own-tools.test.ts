import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vtLibraryFile, OWN_VT_DIR, OWN_TMUX_DIR, TMUX_VERSION } from "@kiwi/core/node/own-tools.ts";
import { keepVtLibrary, keepTmux } from "../desktop/src/own-tools.ts";
import { findVtLibrary, findTmux, ownTmuxes } from "../src/own-tools.ts";
import { spawnOwned, spawnOwnedSync } from "./owned.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-own-tools-"));
  dirs.push(d);
  return d;
}

function fakeTmux(dir: string, says: string, name = "tmux"): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\necho "${says}"\n`, { mode: 0o755 });
  return bin;
}

const unix = process.platform !== "win32";

test.if(unix)("the app's tmux lands in the Kiwi home under its version, where the daemon looks first, and a working copy is kept", async () => {
  const [app, home] = [folder(), folder()];
  const bundled = fakeTmux(app, `tmux ${TMUX_VERSION}`);
  const dest = join(home, OWN_TMUX_DIR, `tmux-${TMUX_VERSION}`);
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(statSync(dest).mode & 0o777).toBe(0o755);
  expect(statSync(join(home, OWN_TMUX_DIR)).mode & 0o777).toBe(0o700);
  expect(findTmux(home, { PATH: app })).toEqual({ path: dest, from: "app" });
  const placed = statSync(dest).mtimeMs;
  await Bun.sleep(20);
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(statSync(dest).mtimeMs).toBe(placed);
  expect(readdirSync(join(home, OWN_TMUX_DIR))).toEqual([`tmux-${TMUX_VERSION}`]);
});

test.if(unix)("keeping the app's tmux runs nothing, so no short-lived child is spawned at every start (#2754)", async () => {
  const [app, home] = [folder(), folder()];
  const ran = join(app, "ran");
  const bundled = join(app, "tmux");
  writeFileSync(bundled, `#!/bin/sh\ntouch "${ran}"\necho "tmux ${TMUX_VERSION}"\n`, { mode: 0o755 });
  const dest = await keepTmux(bundled, home);
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(readdirSync(app)).toEqual(["tmux"]);
});

test.if(unix)("a newer app adds its version next to the old one, which a running server may still need, and the newest comes first", async () => {
  const home = folder();
  await keepTmux(fakeTmux(folder(), "tmux 3.8"), home, "3.8");
  await keepTmux(fakeTmux(folder(), "tmux 3.10a"), home, "3.10a");
  await keepTmux(fakeTmux(folder(), "tmux 3.9"), home, "3.9");
  expect(ownTmuxes(home).map((bin) => bin.slice(bin.lastIndexOf("/") + 1))).toEqual(["tmux-3.10a", "tmux-3.9", "tmux-3.8"]);
});

test.if(unix)("a copy that differs from the app's is replaced, and with no tmux in the app nothing is placed", async () => {
  const home = folder();
  const bundled = fakeTmux(folder(), `tmux ${TMUX_VERSION}`);
  const dest = await keepTmux(bundled, home);
  if (!dest) throw new Error("the app's tmux wasn't placed");
  writeFileSync(dest, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  expect(await keepTmux(bundled, home)).toBe(dest);
  expect(readFileSync(dest, "utf8")).toContain(`tmux ${TMUX_VERSION}`);
  const other = folder();
  expect(await keepTmux(join(folder(), "tmux"), other)).toBeNull();
  expect(readdirSync(other)).toEqual([]);
});

test.if(unix)("with no tmux from the app, the daemon takes KIWI_TMUX, else the tmux on PATH, else none", () => {
  const [home, bin, named] = [folder(), folder(), folder()];
  const onPath = fakeTmux(bin, "tmux 3.5");
  const mine = fakeTmux(named, "tmux 3.6", "my-tmux");
  expect(findTmux(home, { PATH: bin })).toEqual({ path: onPath, from: "path" });
  expect(findTmux(home, { PATH: bin, KIWI_TMUX: mine })).toEqual({ path: mine, from: "env" });
  expect(findTmux(home, { PATH: `${named}:${bin}`, KIWI_TMUX: "my-tmux" })).toEqual({ path: mine, from: "env" });
  expect(findTmux(home, { PATH: bin, KIWI_TMUX: join(named, "missing") })).toBeNull();
  expect(findTmux(home, { PATH: folder() })).toBeNull();
  mkdirSync(join(home, OWN_TMUX_DIR));
  writeFileSync(join(home, OWN_TMUX_DIR, "tmux-3.8"), "not runnable", { mode: 0o644 });
  expect(findTmux(home, { PATH: bin })).toEqual({ path: onPath, from: "path" });
});

test.if(unix)("the app's libkiwi-vt lands in the Kiwi home, is kept while it's the same and replaced when the app ships another", async () => {
  const [app, home] = [folder(), folder()];
  const bundled = join(app, vtLibraryFile());
  writeFileSync(bundled, "library one");
  const dest = join(home, OWN_VT_DIR, vtLibraryFile());
  expect(await keepVtLibrary(bundled, home)).toBe(dest);
  expect(statSync(join(home, OWN_VT_DIR)).mode & 0o777).toBe(0o700);
  const placed = statSync(dest);
  await Bun.sleep(20);
  expect(await keepVtLibrary(bundled, home)).toBe(dest);
  expect(statSync(dest).mtimeMs).toBe(placed.mtimeMs);
  writeFileSync(bundled, "library two");
  expect(await keepVtLibrary(bundled, home)).toBe(dest);
  expect(readFileSync(dest, "utf8")).toBe("library two");
  expect(statSync(dest).ino).not.toBe(placed.ino);
  expect(readdirSync(join(home, OWN_VT_DIR))).toEqual([vtLibraryFile()]);
  expect(await keepVtLibrary(join(app, "missing"), folder())).toBeNull();
});

test.if(unix)("the daemon loads the app's libkiwi-vt, else KIWI_GHOSTTY_VT, else the repo's dist/ build, else none", async () => {
  const [home, dev, repo] = [folder(), folder(), folder()];
  const mine = join(dev, "libkiwi-vt.custom");
  writeFileSync(mine, "dev build");
  expect(findVtLibrary(home, {}, repo)).toBeNull();
  const built = join(repo, vtLibraryFile());
  writeFileSync(built, "repo build");
  expect(findVtLibrary(home, {}, repo)).toEqual({ path: built, from: "repo" });
  expect(findVtLibrary(home, { KIWI_GHOSTTY_VT: join(dev, "missing") }, repo)).toBeNull();
  expect(findVtLibrary(home, { KIWI_GHOSTTY_VT: mine }, repo)).toEqual({ path: mine, from: "env" });
  const bundled = join(folder(), vtLibraryFile());
  writeFileSync(bundled, "app build");
  const dest = (await keepVtLibrary(bundled, home))!;
  expect(findVtLibrary(home, { KIWI_GHOSTTY_VT: mine }, repo)).toEqual({ path: dest, from: "app" });
});

test("build-tmux.sh builds the tmux version the app checks for", () => {
  const script = readFileSync(join(import.meta.dir, "..", "scripts", "build-tmux.sh"), "utf8");
  expect(/^TMUX_VERSION=(.+)$/m.exec(script)?.[1]).toBe(TMUX_VERSION);
});

test.if(unix)(
  "build-tmux.sh's download tries again after a refused answer like HTTP 618, and says it was the download when it never comes",
  async () => {
    const [src, work] = [folder(), folder()];
    mkdirSync(join(src, "pkg-1"));
    writeFileSync(join(src, "pkg-1", "README"), "kept");
    const tarball = join(folder(), "pkg-1.tar.gz");
    expect(spawnOwnedSync(["tar", "-czf", tarball, "-C", src, "pkg-1"]).exitCode).toBe(0);
    const bytes = readFileSync(tarball);
    const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    let asked = 0;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          const refused = /^GET \/gone\.tar\.gz /.test(data.toString()) || ++asked === 1;
          socket.write(refused ? "HTTP/1.1 618 Unknown\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" : `HTTP/1.1 200 OK\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`);
          if (!refused) socket.write(bytes);
          socket.end();
        },
      },
    });
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "build-tmux.sh"), "utf8");
    const fetchFn = /^fetch\(\) \{\n[\s\S]*?\n\}$/m.exec(script)![0];
    const run = async (fn: string, file: string) => {
      const child = spawnOwned(["bash", "-c", `set -euo pipefail\nwork=${work}\n${fn}\nfetch "$1" "$2"`, "fetch", `http://127.0.0.1:${server.port}/${file}`, sha], {
        stdout: "pipe",
        stderr: "pipe",
      });
      return { code: await child.exited, said: await new Response(child.stderr).text() };
    };
    try {
      expect((await run(fetchFn, "pkg-1.tar.gz")).code).toBe(0);
      expect(asked).toBe(2);
      expect(readFileSync(join(work, "pkg-1", "README"), "utf8")).toBe("kept");
      const gone = await run(fetchFn.replace(/--retry \d+/, "--retry 0"), "gone.tar.gz");
      expect(gone.code).toBe(1);
      expect(gone.said).toContain(`build-tmux: could not download http://127.0.0.1:${server.port}/gone.tar.gz`);
    } finally {
      server.stop(true);
    }
  },
  20_000,
);

test.if(unix)(
  "build-tmux.sh takes a source from its second address when the first is dead or never answers, and refuses a file with another checksum from either",
  async () => {
    const [src, work] = [folder(), folder()];
    mkdirSync(join(src, "pkg-1"));
    writeFileSync(join(src, "pkg-1", "README"), "kept");
    const tarball = join(folder(), "pkg-1.tar.gz");
    expect(spawnOwnedSync(["tar", "-czf", tarball, "-C", src, "pkg-1"]).exitCode).toBe(0);
    const bytes = readFileSync(tarball);
    const sha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const mirror = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(new URL(req.url).pathname.startsWith("/good/") ? bytes : "something else") });
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const dead = `http://127.0.0.1:${closed.port}/pkg-1.tar.gz`;
    closed.stop(true);
    const mute = `https://127.0.0.1:${silent.port}/pkg-1.tar.gz`;
    const good = `http://127.0.0.1:${mirror.port}/good/pkg-1.tar.gz`;
    const other = `http://127.0.0.1:${mirror.port}/other/pkg-1.tar.gz`;
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "build-tmux.sh"), "utf8");
    const fetchFn = /^fetch\(\) \{\n[\s\S]*?\n\}$/m
      .exec(script)![0]
      .replace(/--retry \d+/, "--retry 0")
      .replace(/--connect-timeout \d+/, "--connect-timeout 1");
    const run = async (first: string, second: string) => {
      rmSync(join(work, "pkg-1"), { recursive: true, force: true });
      const child = spawnOwned(["bash", "-c", `set -euo pipefail\nwork=${work}\n${fetchFn}\nfetch "$1" "$2" "$3"`, "fetch", first, sha, second], { stdout: "pipe", stderr: "pipe" });
      const code = await child.exited;
      return { code, said: await new Response(child.stderr).text(), unpacked: existsSync(join(work, "pkg-1", "README")) };
    };
    try {
      for (const first of [dead, mute]) {
        const went = await run(first, good);
        expect([went.code, went.unpacked]).toEqual([0, true]);
        expect(went.said).toContain(`build-tmux: could not download ${first}`);
      }
      for (const [first, second] of [
        [other, good],
        [dead, other],
      ] as const) {
        const refused = await run(first, second);
        expect([refused.code, refused.unpacked]).toEqual([1, false]);
        expect(refused.said).toContain(`build-tmux: ${other} has sha256`);
      }
      const neither = await run(dead, dead);
      expect([neither.code, neither.unpacked]).toEqual([1, false]);
    } finally {
      silent.stop(true);
      await mirror.stop(true);
    }
  },
  20_000,
);

test("libkiwi-vt has one file name per platform, the one the app ships and the daemon loads", () => {
  expect(vtLibraryFile("darwin")).toBe("libkiwi-vt.dylib");
  expect(vtLibraryFile("linux")).toBe("libkiwi-vt.so");
});
