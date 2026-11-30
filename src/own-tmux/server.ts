import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openVt, type Vt } from "../vt/vt.ts";
import { loadTheme, rgbOf, saveTheme, themeCommands, type TermTheme } from "./theme.ts";
import { listedPane, PANE_FORMAT, parseControl, seedBytes, tmuxCommand, type ListedPane, type PaneSize } from "./control.ts";

export const OWN_SESSION = "channels";
const HOLD = "@kiwi-hold";
const NEWLINE = 0x0a;
const RUN_MS = 5_000;
const REATTACH_MS = 1_000;
const DETACH_MS = 2_000;
const READY_MS = 3_000;
const SOCKET_MAX = 103;
const MIN_TMUX: readonly [number, number] = [3, 7];

export function ownTmuxRuns(version: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(version);
  if (!m) return /\b(?:master|next)\b/.test(version);
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > MIN_TMUX[0] || (major === MIN_TMUX[0] && minor >= MIN_TMUX[1]);
}

const OWN_TMUX_CONF = [
  "set -s exit-empty off",
  "set -s escape-time 0",
  "set -s focus-events on",
  "set -g default-terminal xterm-256color",
  "set -g history-limit 50000",
  "set -g remain-on-exit failed",
  "set -g window-size manual",
  "set -g default-size 120x40",
  "set -g automatic-rename off",
  "set -g allow-rename off",
  "set -g status off",
  "",
].join("\n");

function ownTmuxDir(home: string): string {
  return join(home, "tmux");
}

export function ownTmuxSocket(home: string): string {
  return join(ownTmuxDir(home), "channels.sock");
}

export interface Reply {
  ok: boolean;
  lines: string[];
}

export type OwnTmuxEvent = { type: "pane"; pane: string; window: string } | { type: "output"; pane: string } | { type: "gone"; pane: string } | { type: "detached" };

export interface OwnPane {
  pane: string;
  window: string;
  vt: Vt | null;
}

interface Tracked extends OwnPane {
  seeding: number;
}

interface Pending {
  want: number;
  got: Reply[];
  done: (replies: Reply[]) => void;
}

type Client = Bun.Subprocess<"pipe", "pipe", "ignore">;

export type VtMaker = (cols: number, rows: number) => Vt;

export interface OwnTmuxOptions {
  vt?: VtMaker | null;
  reattachMs?: number;
}

async function run(argv: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const p = Bun.spawn([...argv], { cwd: homedir(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), RUN_MS);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([p.catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) throw new Error(`${path} isn't this user's own folder, so Channels can't keep its tmux socket there`);
  if ((st.mode & 0o077) !== 0) chmodSync(path, 0o700);
}

export class OwnTmux {
  readonly socket: string;
  readonly conf: string;
  private client: Client | null = null;
  private readonly pending: Pending[] = [];
  private block: { number: number; mine: boolean; lines: string[] } | null = null;
  private readonly tracked = new Map<string, Tracked>();
  private readonly holds = new Set<string>();
  private readonly listeners = new Set<(e: OwnTmuxEvent) => void>();
  private makeVt: VtMaker | null;
  private theme: TermTheme | null;
  private vtWhy: string | null = null;
  private closing = false;
  private attaching: Promise<void> | null = null;
  private resuming: Promise<boolean> | null = null;
  private readonly reattachMs: number;

  constructor(
    readonly home: string,
    readonly bin: string,
    options: OwnTmuxOptions = {},
  ) {
    this.socket = ownTmuxSocket(home);
    this.conf = join(ownTmuxDir(home), "channels.conf");
    this.makeVt = options.vt === undefined ? (cols, rows) => openVt(cols, rows) : options.vt;
    this.reattachMs = options.reattachMs ?? REATTACH_MS;
    this.theme = loadTheme(ownTmuxDir(home));
  }

  tmux(args: readonly string[]): ReturnType<typeof run> {
    return run([this.bin, "-u", "-S", this.socket, ...args]);
  }

  async alive(): Promise<boolean> {
    return (await this.tmux(["list-sessions", "-F", "#{session_name}"])).status === 0;
  }

  attached(): boolean {
    return !!this.client && this.client.exitCode === null && this.client.signalCode === null;
  }

  vtProblem(): string | null {
    return this.vtWhy;
  }

  async usable(): Promise<void> {
    const version = (await run([this.bin, "-V"])).stdout.trim();
    if (!ownTmuxRuns(version))
      throw new Error(
        `Channels runs agents in tmux ${MIN_TMUX.join(".")} or newer, and ${this.bin} is ${version || "not a tmux that runs"} (older ones crash with the window sizes Channels sets): the Channels app brings its own`,
      );
  }

  resume(): Promise<boolean> {
    this.resuming ??= this.resumeOnce().finally(() => (this.resuming = null));
    return this.resuming;
  }

  private async resumeOnce(): Promise<boolean> {
    if (process.platform === "win32" || !(await this.alive())) return false;
    await this.usable();
    await this.attach();
    return true;
  }

  async ensure(): Promise<void> {
    if (process.platform === "win32") throw new Error("Channels' own tmux doesn't run on Windows");
    if (Buffer.byteLength(this.socket) > SOCKET_MAX) throw new Error(`${this.socket} is longer than the ${SOCKET_MAX} bytes a Unix socket path can be: give Kiwi a shorter home`);
    await this.usable();
    this.closing = false;
    privateDir(ownTmuxDir(this.home));
    writeFileSync(this.conf, OWN_TMUX_CONF, { mode: 0o600 });
    if (await this.alive()) {
      await this.tmux(["source-file", this.conf]);
    }
    await this.attach();
  }

  /** The app's theme: tmux answers colour queries with it and tells programs that asked when it changes; every Vt draws its default cells in it. Kept for the next start. */
  async setTheme(theme: TermTheme): Promise<boolean> {
    if (this.theme && this.theme.fg === theme.fg && this.theme.bg === theme.bg && this.theme.cursor === theme.cursor) return true;
    this.theme = theme;
    privateDir(ownTmuxDir(this.home));
    saveTheme(ownTmuxDir(this.home), theme);
    for (const t of this.tracked.values()) this.paint(t.vt);
    if (!this.attached()) return true;
    return (await this.commands(themeCommands(theme))).every((r) => r.ok);
  }

  private paint(vt: Vt | null): void {
    if (vt && this.theme) vt.colors({ fg: rgbOf(this.theme.fg), bg: rgbOf(this.theme.bg), cursor: rgbOf(this.theme.cursor) });
  }

  on(fn: (e: OwnTmuxEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  panes(): OwnPane[] {
    return [...this.tracked.values()].filter((t) => !t.seeding).map(({ pane, window, vt }) => ({ pane, window, vt }));
  }

  vt(pane: string): Vt | null {
    const t = this.tracked.get(pane);
    return t && !t.seeding ? t.vt : null;
  }

  async ready(pane: string, ms = READY_MS): Promise<Vt | null> {
    const end = Date.now() + ms;
    const starting = this.attached() ? null : (this.resuming ?? this.attaching);
    if (starting) await within(starting, ms);
    if (this.vt(pane) || !this.attached()) return this.vt(pane);
    if (!this.tracked.has(pane) && !(await this.command(["display-message", "-p", "-t", pane, "#{pane_id}"])).ok) return null;
    if (this.vt(pane) || !this.attached()) return this.vt(pane);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        off();
        resolve(this.vt(pane));
      };
      const timer = setTimeout(done, Math.max(0, end - Date.now()));
      const off = this.on((e) => {
        if (e.type === "detached" || ((e.type === "pane" || e.type === "gone") && e.pane === pane)) done();
      });
    });
  }

  command(argv: readonly string[]): Promise<Reply> {
    return this.commands([argv]).then((r) => r[0] ?? { ok: false, lines: ["tmux answered nothing"] });
  }

  /** Commands tmux runs as one list, with no output from a pane in between: a reply each, until the first that fails (tmux drops the rest). */
  commands(list: readonly (readonly string[])[]): Promise<Reply[]> {
    return new Promise((resolve) => {
      if (!this.send(list, resolve)) resolve([{ ok: false, lines: ["Channels isn't attached to its tmux"] }]);
    });
  }

  resize(target: string, cols: number, rows: number): Promise<Reply> {
    return this.command(["resize-window", "-t", target, "-x", String(cols), "-y", String(rows)]);
  }

  async detach(): Promise<void> {
    this.closing = true;
    const client = this.client;
    this.client = null;
    this.forget();
    if (!client) return;
    try {
      client.stdin.end();
    } catch {
      // The client already went away with its pipe.
    }
    const quit = await Promise.race([client.exited.then(() => true), Bun.sleep(DETACH_MS).then(() => false)]);
    if (!quit) client.kill();
  }

  async kill(): Promise<void> {
    await this.detach();
    await this.tmux(["kill-server"]);
  }

  private emit(e: OwnTmuxEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // One listener's failure must not stop the others or the reader.
      }
    }
  }

  private send(list: readonly (readonly string[])[], done: (replies: Reply[]) => void): boolean {
    if (!this.client || !this.attached()) return false;
    let line: string;
    try {
      line = list.map(tmuxCommand).join(" ; ");
    } catch (err) {
      done([{ ok: false, lines: [(err as Error).message] }]);
      return true;
    }
    this.pending.push({ want: list.length, got: [], done });
    this.client.stdin.write(`${line}\n`);
    this.client.stdin.flush();
    return true;
  }

  private attach(): Promise<void> {
    if (this.attached()) return Promise.resolve();
    this.attaching ??= this.attachOnce().finally(() => (this.attaching = null));
    return this.attaching;
  }

  private async attachOnce(): Promise<void> {
    const has = async () => (await this.tmux(["has-session", "-t", `=${OWN_SESSION}`])).status === 0;
    if (!(await has())) {
      const made = await this.tmux(["-f", this.conf, "new-session", "-d", "-s", OWN_SESSION, "-n", "hold", "tail", "-f", "/dev/null"]);
      if (made.status !== 0 && !(await has())) throw new Error(`tmux on ${this.socket} wouldn't start its ${OWN_SESSION} session: ${made.stderr.trim() || `exit ${made.status}`}`);
      if (made.status === 0) await this.tmux(["set-option", "-w", "-t", `=${OWN_SESSION}:hold`, HOLD, "1"]);
    }
    const client: Client = Bun.spawn([this.bin, "-u", "-S", this.socket, "-C", "attach-session", "-t", `=${OWN_SESSION}`], {
      cwd: homedir(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.client = client;
    this.closing = false;
    this.pending.length = 0;
    this.block = null;
    this.holds.clear();
    void this.read(client);
    void client.exited.then(() => {
      if (this.client !== client) return;
      this.client = null;
      this.forget();
      this.emit({ type: "detached" });
      if (!this.closing) setTimeout(() => void this.resume().catch(() => {}), this.reattachMs);
    });
    const listed = await this.command(["list-panes", "-s", "-t", `=${OWN_SESSION}`, "-F", `${PANE_FORMAT}\t#{${HOLD}}`]);
    if (!listed.ok) throw new Error(`tmux on ${this.socket} didn't list its panes: ${listed.lines.join(" ")}`);
    if (this.theme) await this.commands(themeCommands(this.theme));
    this.follow(listed.lines);
  }

  private follow(lines: readonly string[]): void {
    for (const line of lines) {
      const p = listedPane(line);
      if (!p) continue;
      if (line.endsWith("\t1")) this.holds.add(p.window);
      else if (!this.tracked.has(p.pane)) this.seed(p.pane, p.window);
    }
  }

  private forget(): void {
    for (const t of this.tracked.values()) t.vt?.close();
    const gone = [...this.tracked.keys()];
    this.tracked.clear();
    for (const r of this.pending.splice(0)) r.done([...r.got, { ok: false, lines: ["tmux's control client went away"] }]);
    this.block = null;
    for (const pane of gone) this.emit({ type: "gone", pane });
  }

  private vtFor(look: ListedPane): Vt | null {
    if (!this.makeVt) return null;
    try {
      return this.makeVt(Math.max(1, look.cols), Math.max(1, look.rows));
    } catch (err) {
      this.vtWhy = (err as Error).message;
      this.makeVt = null;
      return null;
    }
  }

  private seed(pane: string, window: string): void {
    const had = this.tracked.get(pane);
    const t: Tracked = had ?? { pane, window, vt: null, seeding: 0 };
    t.window = window;
    const round = ++t.seeding;
    this.tracked.set(pane, t);
    const sent = this.send(
      [
        ["display-message", "-p", "-t", pane, PANE_FORMAT],
        ["capture-pane", "-p", "-q", "-e", "-N", "-a", "-t", pane],
        ["capture-pane", "-p", "-e", "-N", "-S", "-", "-t", pane],
      ],
      ([shown, alternate, all]) => {
        if (this.tracked.get(pane) !== t || t.seeding !== round) return;
        const look = shown?.ok ? listedPane(shown.lines[0] ?? "") : null;
        if (!all?.ok || !look || look.pane !== pane) {
          this.tracked.delete(pane);
          t.vt?.close();
          if (had) this.emit({ type: "gone", pane });
          return;
        }
        const main = look.alternate && alternate?.ok ? alternate.lines : null;
        t.vt?.close();
        t.vt = this.vtFor(look);
        this.paint(t.vt);
        t.vt?.write(seedBytes(look, all.lines, main));
        t.seeding = 0;
        this.emit({ type: "pane", pane, window: t.window });
      },
    );
    if (!sent) this.tracked.delete(pane);
  }

  private drop(pane: string): void {
    const t = this.tracked.get(pane);
    if (!t) return;
    this.tracked.delete(pane);
    t.vt?.close();
    this.emit({ type: "gone", pane });
  }

  private layout(window: string, panes: PaneSize[]): void {
    if (this.holds.has(window)) return;
    const now = new Set(panes.map((p) => p.pane));
    for (const t of [...this.tracked.values()]) if (t.window === window && !now.has(t.pane)) this.drop(t.pane);
    for (const p of panes) {
      const t = this.tracked.get(p.pane);
      const same = !!t && !t.seeding && t.window === window && (!t.vt || (t.vt.cols === p.cols && t.vt.rows === p.rows));
      if (!same) this.seed(p.pane, window);
    }
  }

  private async windowAdded(window: string): Promise<void> {
    const listed = await this.command(["list-panes", "-t", window, "-F", `${PANE_FORMAT}\t#{${HOLD}}`]);
    if (listed.ok) this.follow(listed.lines);
  }

  private async read(client: Client): Promise<void> {
    let buf = new Uint8Array(0);
    for await (const chunk of client.stdout) {
      if (this.client !== client) return;
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf);
      next.set(chunk, buf.length);
      let from = 0;
      for (let nl = next.indexOf(NEWLINE); nl >= 0; nl = next.indexOf(NEWLINE, from)) {
        this.line(next.subarray(from, nl));
        from = nl + 1;
      }
      buf = next.slice(from);
    }
  }

  private line(bytes: Uint8Array): void {
    if (this.block) {
      const e = parseControl(bytes);
      if ((e.kind === "end" || e.kind === "error") && e.number === this.block.number) {
        const { mine, lines } = this.block;
        this.block = null;
        const p = mine ? this.pending[0] : undefined;
        if (!p) return;
        p.got.push({ ok: e.kind === "end", lines });
        if (e.kind === "error" || p.got.length >= p.want) {
          this.pending.shift();
          p.done(p.got);
        }
      } else this.block.lines.push(new TextDecoder().decode(bytes));
      return;
    }
    const e = parseControl(bytes);
    switch (e.kind) {
      case "begin":
        this.block = { number: e.number, mine: e.mine, lines: [] };
        return;
      case "output": {
        const t = this.tracked.get(e.pane);
        if (!t || t.seeding) return;
        t.vt?.write(e.data);
        this.emit({ type: "output", pane: e.pane });
        return;
      }
      case "window-add":
        void this.windowAdded(e.window);
        return;
      case "window-close":
        for (const t of [...this.tracked.values()]) if (t.window === e.window) this.drop(t.pane);
        return;
      case "layout":
        this.layout(e.window, e.panes);
        return;
      default:
        return;
    }
  }
}
