import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnOwnedSync } from "./owned.ts";

const root = join(import.meta.dir, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function app(versionScript: string, body: string, installed?: string): { dir: string; seen: unknown } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-beside-")));
  dirs.push(dir);
  const at = (...p: string[]) => JSON.stringify(join(dir, ...p));
  mkdirSync(join(dir, "resources"));
  mkdirSync(join(dir, "home"));
  const bundled = join(dir, "resources", "kiwi");
  writeFileSync(bundled, `#!/bin/sh\nif [ "$1" = daemon ]; then echo spawned >> ${at("spawned")}; else ${versionScript}; fi\n`);
  chmodSync(bundled, 0o755);
  if (installed) {
    mkdirSync(join(dir, "install"));
    writeFileSync(join(dir, "install", "kiwi"), installed, { mode: 0o755 });
  }
  const script = join(dir, "run.ts");
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from "node:fs";
import { keepDaemon, kiwiCli, startOwnCli } from ${JSON.stringify(join(root, "desktop/src/bundled-daemon.ts"))};
import { daemonSocketPath } from ${JSON.stringify(join(root, "desktop/src/daemon-client.ts"))};
import { useHost } from ${JSON.stringify(join(root, "desktop/src/host.ts"))};
import { fakeHost } from ${JSON.stringify(join(root, "test/fake-host.ts"))};
useHost(fakeHost({ packaged: true, version: "9.9.9", paths: { resources: ${at("resources")}, data: ${at("data")} } }).host);
const answer = (line: string | null) =>
  Bun.listen({ unix: daemonSocketPath(), socket: { data: (socket) => void (line === null ? socket.terminate() : socket.write(line + "\\n")) } });
const lock = () => writeFileSync(${at("home", "daemon.lock")}, String(process.pid));
const spawned = async () => {
  await Bun.sleep(300);
  return existsSync(${at("spawned")});
};
const print = (seen: unknown) => console.log(JSON.stringify(seen));
${body}
process.exit(0);
`,
  );
  const r = spawnOwnedSync(["bun", script], {
    cwd: dir,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: join(dir, "home"),
      SHELL: "/bin/zsh",
      TMPDIR: process.env["TMPDIR"] ?? "/tmp",
      KIWI_HOME: join(dir, "home"),
      KIWI_INSTALL: join(dir, "install"),
      HOMEBREW_PREFIX: join(dir, "nobrew"),
    },
  });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return { dir, seen: JSON.parse(r.stdout.toString()) as unknown };
}

const VERSION = 'echo "kiwi 9.9.9"';
const REFUSES = `'{"id":1,"ok":false,"error":"this daemon answers only a caller holding its token"}'`;

describe.skipIf(process.platform === "win32")("a daemon that runs and holds its lock gets no second one beside it", () => {
  test("when it answers in a way the app can't use", () => {
    expect(app(VERSION, `answer(${REFUSES}); lock(); await keepDaemon(() => true); print(await spawned());`).seen).toBe(false);
  }, 30_000);

  test("when it takes the connection and says nothing", () => {
    expect(app(VERSION, `answer(null); lock(); await keepDaemon(() => true); print(await spawned());`).seen).toBe(false);
  }, 30_000);

  test("one that can't be used and holds no lock is followed by a new one, as before", () => {
    expect(app(VERSION, `answer(${REFUSES}); await keepDaemon(() => true); print(await spawned());`).seen).toBe(true);
  }, 30_000);
});

test.skipIf(process.platform === "win32")(
  "a command asked for while the app still places its CLI waits for it and runs the placed one",
  () => {
    const { dir, seen } = app(`sleep 1; ${VERSION}`, `const placed = startOwnCli(); print(await kiwiCli()); await placed;`);
    expect(seen).toBe(join(dir, "install", "kiwi"));
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "an installed CLI that never answers and ignores being stopped holds no command up for good",
  () => {
    const { dir, seen } = app(VERSION, `void startOwnCli(); print(await kiwiCli());`, "#!/bin/sh\ntrap '' TERM\nsleep 20\nsleep 20\n");
    expect(seen).toBe(join(dir, "resources", "kiwi"));
  },
  30_000,
);
