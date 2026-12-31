import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { NO_HOME } from "../../test/kiwi-home.ts";

const [app, out] = [process.argv[2], process.argv[3]];
const screen = process.env.XVFB_FBDIR ? join(process.env.XVFB_FBDIR, "Xvfb_screen0") : null;
if (!app || !out || !screen || process.platform !== "linux" || !process.env.DISPLAY) {
  console.error("usage (on Linux, under Xvfb started with -fbdir $XVFB_FBDIR): bun desktop/scripts/start-failure-check.ts <the app's folder, with bin/launcher> <folder for the screenshot>");
  process.exit(2);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function find(dir: string, ends: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? find(full, ends) : full.endsWith(ends) ? [full] : [];
  });
}

function png(xwd: Buffer): Buffer {
  const at = (i: number): number => xwd.readUInt32BE(i * 4);
  const [headerSize, width, height, byteOrder, bitsPerPixel, bytesPerLine, colors] = [at(0), at(4), at(5), at(7), at(11), at(12), at(19)];
  if (bitsPerPixel !== 32 && bitsPerPixel !== 24) throw new Error(`the screen dump has ${bitsPerPixel} bits per pixel, not 24 or 32`);
  const step = bitsPerPixel / 8;
  const start = headerSize + colors * 12;
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      const p = start + y * bytesPerLine + x * step;
      const [r, g, b] = byteOrder === 0 ? [xwd[p + 2]!, xwd[p + 1]!, xwd[p]!] : [xwd[p + step - 3]!, xwd[p + step - 2]!, xwd[p + step - 1]!];
      rows.set([r, g, b], row + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const frame = Buffer.alloc(8 + body.length);
    frame.writeUInt32BE(data.length, 0);
    body.copy(frame, 4);
    frame.writeUInt32BE(Number(Bun.hash.crc32(body)), 4 + body.length);
    return frame;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const root = mkdtempSync(join(tmpdir(), "kiwi-start-failure-"));
const broken = join(root, "app");
const home = join(root, "home");
mkdirSync(home);
mkdirSync(out, { recursive: true });
cpSync(app, broken, { recursive: true, verbatimSymlinks: true });
const templates = find(broken, join("page", "index.html"));
if (templates.length !== 1) {
  console.error(`start-failure-check: expected one page/index.html in the app, found ${templates.length}`);
  process.exit(1);
}
rmSync(templates[0]!);

type Listing = { kind: "listed"; ids: string[] } | { kind: "failed"; why: string };
type OnScreen = { id: string; name: string };
type Sample = { ms: number; running: boolean } & ({ kind: "listed"; windows: OnScreen[] } | { kind: "failed"; why: string });

const visible = (): Listing => {
  const run = spawnSync("xdotool", ["search", "--onlyvisible", "--name", ".*"], { encoding: "utf8", timeout: 5000 });
  const ids = (run.stdout ?? "").split("\n").filter(Boolean);
  const err = (run.stderr ?? "").trim();
  if (run.error) return { kind: "failed", why: `xdotool didn't run: ${run.error.message}` };
  if (run.signal) return { kind: "failed", why: `xdotool was killed by ${run.signal}${err ? `: ${err}` : ""}` };
  if (err || (run.status !== 0 && !(run.status === 1 && !ids.length))) return { kind: "failed", why: `xdotool exited ${run.status}: ${err || "no stderr"}; listed ${ids.join(" ") || "nothing"}` };
  return { kind: "listed", ids };
};
const started = performance.now();
const first = visible();
if (first.kind === "failed") {
  console.error(`start-failure-check: the windows already on screen couldn't be listed, so a new one can't be told apart from them: ${first.why}`);
  rmSync(root, { recursive: true, force: true });
  process.exit(1);
}
const before = new Set(first.ids);
const problems: string[] = [];
const child = spawn(join(broken, "bin", "launcher"), [], {
  env: {
    ...process.env,
    ...NO_HOME,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  },
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let said = "";
child.stdout.on("data", (d: Buffer) => (said += d.toString()));
child.stderr.on("data", (d: Buffer) => (said += d.toString()));
let code: number | null | undefined;
child.on("exit", (c) => (code = c));

const logged = (): string => {
  const log = existsSync(home) ? find(home, "main.log")[0] : undefined;
  return log ? readFileSync(log, "utf8") : "";
};
const nameOf = (id: string): string => {
  const run = spawnSync("xdotool", ["getwindowname", id], { encoding: "utf8", timeout: 3000 });
  return run.status === 0 ? (run.stdout ?? "").trim() : `(no name: ${(run.stderr ?? "").trim() || run.error?.message || `exit ${run.status}`})`;
};
const ms = (): number => Math.round(performance.now() - started);
const samples: Sample[] = [];
const sample = (): Sample => {
  const listing = visible();
  const windows = listing.kind === "listed" ? listing.ids.filter((id) => !before.has(id)).map((id) => ({ id, name: nameOf(id) })) : [];
  const at = { ms: ms(), running: code === undefined };
  const taken: Sample = listing.kind === "failed" ? { ...at, kind: "failed", why: listing.why } : { ...at, kind: "listed", windows };
  samples.push(taken);
  return taken;
};
const stillListed = (seen: OnScreen[]): OnScreen[] => {
  const last = samples.at(-1);
  return last?.kind === "listed" ? seen.filter((w) => last.windows.some((x) => x.id === w.id)) : [];
};
const steady = (): OnScreen[] => {
  const recent = samples.slice(-3);
  if (recent.length < 3 || !recent.every((s) => s.running)) return [];
  const lists = recent.flatMap((s) => (s.kind === "listed" ? [s.windows] : []));
  const [a, b, c] = lists;
  if (!a || !b || !c) return [];
  return c.filter((w) => a.some((x) => x.id === w.id) && b.some((x) => x.id === w.id));
};
const pressOk = (): void => {
  const now = sample();
  for (const w of now.kind === "listed" ? now.windows : []) {
    spawnSync("xdotool", ["windowfocus", "--sync", w.id], { timeout: 3000 });
    spawnSync("xdotool", ["key", "--window", w.id, "Return"]);
  }
  spawnSync("xdotool", ["key", "Return"]);
};
const shown = (windows: OnScreen[]): string => windows.map((w) => `${w.id} "${w.name}"`).join(", ");
const what = (s: Sample): string => `app ${s.running ? "running" : "quit"}: ${s.kind === "failed" ? `xdotool failed: ${s.why}` : shown(s.windows) || "no new window"}`;
const timeline = (all: Sample[]): string[] => {
  const runs: { from: Sample; to: Sample }[] = [];
  for (const s of all) {
    const open = runs.at(-1);
    if (open && what(open.to) === what(s)) open.to = s;
    else runs.push({ from: s, to: s });
  }
  return runs.map(({ from, to }) => `  ${String(from.ms).padStart(6)} ms${to === from ? "" : ` to ${to.ms} ms`}, ${what(from)}`);
};
const tail = (text: string): string => text.trimEnd().split("\n").slice(-30).join("\n") || "(empty)";

let mainLog: string;
try {
  let windows: OnScreen[] = [];
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline && code === undefined && !windows.length) {
    sample();
    const seen = steady();
    await sleep(500);
    if (!seen.length || code !== undefined) continue;
    sample();
    await sleep(100);
    windows = code === undefined ? stillListed(seen) : [];
  }
  if (!logged().includes("the window couldn't start")) problems.push(`main.log doesn't say the window couldn't start: ${logged().slice(0, 400) || "empty"}`);
  if (!said.includes("Channels: the window couldn't start")) problems.push("the console doesn't say the window couldn't start");
  if (code !== undefined) problems.push(`the app quit (${code}) before anyone could read why`);
  if (!windows.length) problems.push("no message box stayed on screen for three samples in a row");
  console.log(`windows on screen: ${shown(windows) || "none"}`);
  if (existsSync(screen)) writeFileSync(join(out, "start-failure.png"), png(readFileSync(screen)));
  else problems.push(`Xvfb left no screen dump at ${screen}`);
  for (let i = 0; i < 20 && code === undefined; i++) {
    if (i % 2 === 0) pressOk();
    await sleep(500);
  }
  if (code === undefined) problems.push("the app was still running 10 s after OK was pressed");
  else if (code !== 1) problems.push(`the app quit with ${code}, not 1`);
} finally {
  if (code === undefined) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The group ended between the check and the signal.
    }
  }
  mainLog = logged();
  writeFileSync(join(out, "start-failure.log"), `${said}\n--- main.log ---\n${mainLog}`);
  rmSync(root, { recursive: true, force: true });
}

for (const p of problems) console.error(`start-failure-check: ${p}`);
if (problems.length) {
  console.error(`start-failure-check: every sample of new visible windows, in ms since the start (the app's exit: ${code === undefined ? "none" : code}):\n${timeline(samples).join("\n")}`);
  console.error(`start-failure-check: the end of main.log:\n${tail(mainLog)}`);
  console.error(`start-failure-check: the end of the app's console:\n${tail(said)}`);
}
if (!problems.length) console.log(`a start that fails logs why, shows a message box and quits with 1 once it is dismissed; screenshot in ${join(out, "start-failure.png")}`);
process.exit(problems.length ? 1 : 0);
