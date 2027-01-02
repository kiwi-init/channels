import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const IMAGE = "channels-wallet-check";
const PARTS = ["gnome-cancelled", "kwallet-cancelled", "kwallet-older"] as const;
const LIMIT_S = 150;
const here = join(import.meta.dir, "wallet-check");

const [given, kept] = process.argv.slice(2);
if (!given || !kept || process.platform !== "linux" || !existsSync(join(given, "channels"))) {
  console.error(
    "usage (on Linux, with docker; every window opens on a screen inside a container, never on yours):\n  bun desktop/scripts/wallet-check.ts <linux-unpacked, from el-pack --kind test> <folder for pictures and logs>",
  );
  process.exit(2);
}
const app = resolve(given);
const out = resolve(kept);

async function docker(args: readonly string[]): Promise<{ code: number; said: string }> {
  const p = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [said, erred, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, said: `${said}${erred}`.trim() };
}

async function part(name: (typeof PARTS)[number], tools: string): Promise<boolean> {
  const box = `${IMAGE}-${name}-${process.pid}`;
  const session = ["dbus-run-session", "--", "timeout", String(LIMIT_S), "bun", "/tools/inside.js", name];
  const mounts = ["-v", `${app}:/app:ro`, "-v", `${tools}:/tools:ro`, "-v", `${process.execPath}:/usr/local/bin/bun:ro`];
  try {
    const ran = await docker(["run", "--name", box, "--init", "--network", "none", "--shm-size", "512m", ...mounts, IMAGE, ...session]);
    const folder = join(out, name);
    rmSync(folder, { recursive: true, force: true });
    const copied = await docker(["cp", `${box}:/tmp/out`, folder]);
    console.log(`${name}\n${ran.said}${copied.code === 0 ? "" : `\n${copied.said}`}\n`);
    if (ran.code === 124) console.log(`FAIL  ${name} was stopped after ${LIMIT_S} s`);
    return ran.code === 0;
  } finally {
    await docker(["rm", "-f", box]);
  }
}

const tools = mkdtempSync(join(tmpdir(), "kiwi-wallet-check-"));
try {
  chmodSync(tools, 0o755);
  mkdirSync(out, { recursive: true });
  const built = await Bun.build({ entrypoints: [join(here, "inside.ts")], target: "bun", outdir: tools });
  if (!built.success) throw new AggregateError(built.logs, "the part that runs in the container didn't build");
  const image = await docker(["build", "-q", "-t", IMAGE, here]);
  if (image.code !== 0) throw new Error(`the container's image didn't build:\n${image.said}`);
  const held = await Promise.all(PARTS.map((name) => part(name, tools)));
  const failed = PARTS.filter((_, i) => !held[i]);
  if (failed.length) {
    console.error(`wallet-check failed: ${failed.join(", ")} (pictures and logs in ${out})`);
    process.exitCode = 1;
  } else console.log("wallet-check: the store holds with a real KDE wallet and a real GNOME keyring");
} finally {
  rmSync(tools, { recursive: true, force: true });
}
