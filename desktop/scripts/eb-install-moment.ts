import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  started: number;
  stat: string;
  cmd: string;
}

export type Look = { kind: "frozen"; probe: Proc | null } | { kind: "missed" | "never" | "ended"; ms: number };

const STOP_MS = 10_000;
const SETTLE_MS = 250;
const START_SLACK_MS = process.platform === "darwin" ? 0 : 2_000;
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const code = (e: unknown): unknown => (e instanceof Error && "code" in e ? e.code : null);

export function processes(): Proc[] {
  const ps = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,lstart=,stat=,command=", "-www"], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, maxBuffer: 64 * 1024 ** 2 });
  const found = (ps.stdout ?? "").split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(\S+)\s*(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: Date.parse(m[4]!), stat: m[5]!, cmd: m[6]! }] : [];
  });
  if (ps.status !== 0 || !found.some((p) => p.pid === process.pid)) throw new Error(`ps didn't list the processes (${ps.error?.message ?? `exit ${ps.status}`}): ${(ps.stderr ?? "").trim()}`);
  return found;
}

const ending = (p: Proc): boolean => p.stat.startsWith("Z") || p.stat.includes("E");
const same = (a: Proc, b: Proc): boolean => a.pid === b.pid && Math.abs(a.started - b.started) <= START_SLACK_MS;
export const probing = (p: Proc): boolean => p.cmd.includes("/kiwi.js --version");

function send(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (e) {
    // ESRCH: it ended already, which the next look shows.
    if (code(e) !== "ESRCH") throw e;
  }
}

export interface Launched {
  root: number;
  mark: string;
  ended: () => boolean;
}

export class Launch {
  readonly #app: Launched;
  #known: Proc[] = [];

  constructor(app: Launched) {
    this.#app = app;
  }

  look(): Proc[] {
    const all = processes();
    const known = all.filter((p) => this.#known.some((k) => same(k, p)));
    const grouped = !this.#app.ended() || known.some((p) => p.pgid === this.#app.root);
    const ours = all.filter((p) => p.pid !== process.pid && (known.includes(p) || (grouped && p.pgid === this.#app.root) || p.cmd.includes(this.#app.mark) || known.some((k) => k.pid === p.ppid)));
    this.#known = ours;
    return ours.filter((p) => !ending(p));
  }

  async freeze(): Promise<Proc[] | null> {
    for (const end = Date.now() + STOP_MS; ; await later(10)) {
      if (this.#app.ended()) return null;
      send(-this.#app.root, "SIGSTOP");
      let running: Proc[] = [];
      for (const settled = Date.now() + SETTLE_MS; Date.now() < settled; await later(5)) {
        const group = this.look().filter((p) => p.pgid === this.#app.root);
        running = group.filter((p) => !p.stat.startsWith("T"));
        if (this.#app.ended() || !group.length) return null;
        if (!running.length) return group;
      }
      if (Date.now() > end) throw new Error(`still running ${STOP_MS / 1000}s after SIGSTOP: ${running.map((p) => `${p.pid} ${p.stat} ${p.cmd}`).join(" | ")}`);
      this.thaw();
    }
  }

  thaw(): void {
    if (!this.#app.ended()) send(-this.#app.root, "SIGCONT");
  }

  quit(spared: (p: Proc) => boolean): void {
    const app = this.look().filter((p) => p.pgid === this.#app.root && !spared(p));
    for (const p of app) send(p.pid, "SIGTERM");
    for (const p of app) send(p.pid, "SIGCONT");
  }

  end(): void {
    try {
      this.look();
    } finally {
      for (const p of this.#known) send(p.pid, "SIGKILL");
      if (!this.#app.ended()) send(-this.#app.root, "SIGKILL");
    }
  }
}

function names(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    // Not made yet, or gone since it was listed: nothing in it either way.
    if (code(e) === "ENOENT") return [];
    throw e;
  }
}

function filesUnder(dir: string, wanted: (name: string) => boolean, depth = 0): string[] {
  if (depth > 8) return [];
  return names(dir).flatMap((name) => {
    const p = join(dir, name);
    const s = lstatSync(p, { throwIfNoEntry: false });
    if (s?.isDirectory()) return filesUnder(p, wanted, depth + 1);
    return s && wanted(name) ? [p] : [];
  });
}

export function halfMade(home: string): string[] {
  return filesUnder(home, (name) => /(^|\.)(new|link|aside)-\d+-/.test(name)).map((p) => {
    const size = lstatSync(p, { throwIfNoEntry: false })?.size ?? 0;
    return `${p.slice(home.length + 1)} (${(size / 1024 ** 2).toFixed(0)} MB)`;
  });
}

export function mainLog(home: string): string {
  const file = filesUnder(home, (name) => name === "main.log")[0];
  return file ? readFileSync(file, "utf8").trimEnd().split("\n").slice(-20).join("\n") : "(the app wrote none)";
}

function unpacking(home: string): boolean {
  const versions = join(home, ".kiwi", "versions");
  return names(versions).some((version) => names(join(versions, version)).some((name) => name.includes(".new-")));
}

const installed = (home: string): boolean => existsSync(join(home, ".kiwi", "bin", "kiwi"));

export async function freezeInstall(app: Launched, launch: Launch, home: string, ms: number, withProbe: boolean): Promise<Look> {
  const began = Date.now();
  while (Date.now() - began < ms) {
    if (app.ended()) return { kind: "ended", ms: Date.now() - began };
    if (!unpacking(home)) {
      if (installed(home)) return { kind: "missed", ms: Date.now() - began };
      await later(1);
      continue;
    }
    const group = await launch.freeze();
    if (!group) return { kind: "ended", ms: Date.now() - began };
    const probe = group.find(probing) ?? null;
    if (unpacking(home) && (probe || !withProbe)) return { kind: "frozen", probe };
    launch.thaw();
    await later(10);
  }
  return { kind: "never", ms: Date.now() - began };
}

export function outlived(launch: Launch, probe: Proc | null, installing: (p: Proc) => boolean): Proc[] {
  return launch.look().filter((p) => installing(p) || (probe !== null && same(p, probe)));
}

export function whyNot(look: Exclude<Look, { kind: "frozen" }>, home: string): string {
  const at = `${(look.ms / 1000).toFixed(1)}s`;
  const what = {
    missed: `the CLI was in place after ${at}, but this check never saw it being installed`,
    never: `no CLI was in place after ${at}, and this check never saw one being installed`,
    ended: `the app ended by itself after ${at}, before this check saw a CLI being installed`,
  }[look.kind];
  return `${what}. The end of main.log:\n${mainLog(home)}`;
}
