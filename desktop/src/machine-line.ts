import { readDoing, readSessionAnswer, type AgentDoing, type SessionAnswer, type SessionAsk } from "@kiwi/core/agent-session.ts";
import { signRequest } from "@kiwi/core/auth.ts";
import { makeAsk } from "@kiwi/core/machine-ask.ts";
import { LineEnd, RowSets } from "@kiwi/core/machine-line.ts";
import { newSecret } from "@kiwi/core/mailbox.ts";
import { WS_PROTOCOL } from "@kiwi/core/protocol.ts";

import type { Asker } from "./remote.ts";

const OPEN_MS = 15_000;
const ANSWER_MS = 35_000;
const IDLE_MS = 60_000;
const REFUSED_MS = 30_000;
const DROPPED_MS = 1_000;
const DOING_FIRST_MS = 1_500;
const DOING_WANTED_MS = 30_000;
const DOING_STALE_MS = 20_000;
const ASKS_AT_ONCE = 12;

interface Machine {
  pk: string;
  xpk: string;
}

type Raw = Record<string, unknown>;

export class LineClosed extends Error {
  constructor(
    message: string,
    readonly sent: boolean,
  ) {
    super(message);
  }
}

const raw = (v: unknown): Raw | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : null);

interface Waiting {
  key?: string;
  settle: (got: Raw) => void;
  fail: (why: string) => void;
}

class Line {
  readonly ready: Promise<void>;
  closed = false;
  greeted = false;
  usedAt = Date.now();
  private readonly rows = new RowSets();
  private readonly waiting = new Map<number, Waiting>();
  private ws: WebSocket | null = null;
  private end: LineEnd | null = null;
  private n = 0;
  private sending: Promise<void> = Promise.resolve();
  private reading: Promise<void> = Promise.resolve();
  private readonly idle: ReturnType<typeof setInterval>;

  constructor(
    private readonly asker: Asker,
    private readonly machine: Machine,
    private readonly onClose: (line: Line) => void,
  ) {
    this.idle = setInterval(() => {
      if (!this.waiting.size && Date.now() - this.usedAt > IDLE_MS) this.close("nothing was asked for a while");
    }, IDLE_MS / 4);
    this.idle.unref?.();
    this.ready = this.open();
    this.ready.catch(() => {});
  }

  get full(): boolean {
    return this.waiting.size >= ASKS_AT_ONCE;
  }

  async ask(verb: string, params: object, key?: string): Promise<Raw> {
    this.usedAt = Date.now();
    await this.ready;
    const { end, ws } = this;
    if (this.closed || !end || !ws) throw new LineClosed("the line to that computer closed", false);
    const n = ++this.n;
    const got = new Promise<Raw>((settle, reject) => {
      const timer = setTimeout(() => this.close("that computer didn't answer"), ANSWER_MS);
      const over = (finish: () => void): void => {
        clearTimeout(timer);
        this.waiting.delete(n);
        finish();
      };
      this.waiting.set(n, { ...(key === undefined ? {} : { key }), settle: (v) => over(() => settle(v)), fail: (why) => over(() => reject(new LineClosed(why, true))) });
    });
    const boxes = end.seal({ ...params, n, verb });
    this.sending = this.sending.then(async () => {
      for (const box of await boxes) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ box }));
    });
    return got;
  }

  close(why: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.idle);
    this.ws?.close();
    this.onClose(this);
    for (const w of [...this.waiting.values()]) w.fail(why);
  }

  private async open(): Promise<void> {
    const reply = newSecret();
    const path = `/v1/machine/${this.machine.pk}/line`;
    const [end, { box }, auth] = await Promise.all([
      LineEnd.open(reply, "app"),
      makeAsk(this.asker.signer, this.machine, { verb: "line", args: {}, reply }),
      signRequest(this.asker.signer, `machine:${this.machine.pk}`, "GET", path),
    ]);
    if (this.closed) throw new LineClosed("the line to that computer closed", false);
    this.end = end;
    const url = new URL(path, this.asker.relay);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    const ws = new WebSocket(url, [WS_PROTOCOL, auth]);
    this.ws = ws;
    await new Promise<void>((settle, reject) => {
      const fail = (why: string): void => {
        clearTimeout(timer);
        this.close(why);
        reject(new LineClosed(why, false));
      };
      const timer = setTimeout(() => fail("that computer didn't answer"), OPEN_MS);
      ws.addEventListener("open", () => ws.send(JSON.stringify({ box })));
      ws.addEventListener("error", () => fail("couldn't open a line to that computer"));
      ws.addEventListener("close", () => fail("the line to that computer closed"));
      ws.addEventListener("message", (e) => {
        this.reading = this.reading.then(async () => {
          const got = await this.read(end, e.data);
          if (got === "more" || this.closed) return;
          if (!got) return fail("that computer's answer couldn't be read");
          if (got["n"] !== 0) return this.take(got);
          if (got["ok"] !== true) return fail("that computer doesn't take this app's lines");
          clearTimeout(timer);
          this.greeted = true;
          settle();
        });
      });
    });
  }

  private async read(end: LineEnd, data: unknown): Promise<Raw | "more" | null> {
    try {
      const box = raw(JSON.parse(String(data)))?.["box"];
      const got = typeof box === "string" ? await end.read(box) : null;
      if (got?.state === "more") return "more";
      return got?.state === "message" ? raw(got.message) : null;
    } catch {
      // Not a frame of ours: the caller closes the line.
      return null;
    }
  }

  private take(got: Raw): void {
    const w = this.waiting.get(got["n"] as number);
    if (!w) return;
    const whole = w.key === undefined ? got : this.rows.whole(w.key, got);
    if (whole) w.settle(whole);
    else this.close("that computer's answer didn't fit what came before it");
  }
}

interface Kept {
  line: Line | null;
  notBefore: number;
}

interface DoingWatch {
  rows: AgentDoing[] | null;
  at: number;
  wantedAt: number;
  first: Promise<void>;
}

const lines = new Map<string, Kept>();
const doings = new Map<string, DoingWatch>();
const working = new Map<string, boolean>();

const keyOf = (asker: Asker, machine: Machine): string => `${asker.relay}\n${asker.signer.pk}\n${machine.pk}`;

export function closeLines(): void {
  for (const { line } of [...lines.values()]) line?.close("this app closed its lines");
  lines.clear();
  doings.clear();
  working.clear();
}

export async function askOnLine(asker: Asker, machine: Machine, verb: string, params: object, rowsKey?: string): Promise<Raw> {
  const key = keyOf(asker, machine);
  const kept: Kept = lines.get(key) ?? { line: null, notBefore: 0 };
  lines.set(key, kept);
  if (!kept.line) {
    if (Date.now() < kept.notBefore) throw new LineClosed("that computer isn't answering now", false);
    kept.line = new Line(asker, machine, (gone) => {
      if (kept.line !== gone) return;
      kept.line = null;
      kept.notBefore = Date.now() + (gone.greeted ? DROPPED_MS : REFUSED_MS);
    });
  }
  if (kept.line.full) throw new LineClosed("that computer has too many asks waiting", false);
  const got = await kept.line.ask(verb, params, rowsKey);
  if (got["why"] === "off" || got["why"] === "not-allowed") throw new LineClosed("that computer doesn't take this app's lines", got["ran"] === true);
  return got;
}

function toldOf(got: Raw): Raw {
  if (got["ok"] === true) return got;
  throw new Error(typeof got["error"] === "string" ? got["error"] : "that computer couldn't answer");
}

export async function sessionOnLine(asker: Asker, machine: Machine, ask: SessionAsk): Promise<SessionAnswer> {
  const { room, agent, limit = 200, seen, row } = ask;
  const seat = `${keyOf(asker, machine)}\n${room}\n${agent}`;
  const was = working.get(seat);
  const got = toldOf(
    await askOnLine(
      asker,
      machine,
      "session",
      { room, agent, limit, ...(row ? { row } : seen ? { seen, ...(was === undefined ? {} : { working: was }) } : {}) },
      row ? undefined : `${room}/${agent}/${limit}`,
    ),
  );
  const answer = readSessionAnswer(got);
  if (answer.hosted) working.set(seat, answer.working);
  return answer;
}

async function follow(asker: Asker, machine: Machine, room: string, w: DoingWatch, onFirst: () => void): Promise<void> {
  let seen: string | undefined;
  while (Date.now() - w.wantedAt < DOING_WANTED_MS) {
    try {
      const got = toldOf(await askOnLine(asker, machine, "doing", { room, ...(seen ? { seen } : {}) }));
      if (got["same"] !== true) w.rows = readDoing(got["agents"]);
      seen = typeof got["seen"] === "string" ? got["seen"] : undefined;
      w.at = Date.now();
      onFirst();
    } catch {
      // That computer is off, or the line dropped: what it said last goes stale, and it is asked again.
      onFirst();
      if (Date.now() - w.at > DOING_STALE_MS) [w.rows, seen] = [null, undefined];
    }
    await new Promise((r) => setTimeout(r, DROPPED_MS));
  }
}

export async function doingOnLine(asker: Asker, machine: Machine, room: string): Promise<AgentDoing[]> {
  const key = `${keyOf(asker, machine)}\n${room}`;
  let w = doings.get(key);
  if (!w) {
    let onFirst = (): void => {};
    const first = new Promise<void>((r) => (onFirst = r));
    const watch: DoingWatch = { rows: null, at: 0, wantedAt: Date.now(), first };
    w = watch;
    doings.set(key, watch);
    void follow(asker, machine, room, watch, onFirst).finally(() => {
      if (doings.get(key) === watch) doings.delete(key);
    });
  }
  w.wantedAt = Date.now();
  await Promise.race([w.first, new Promise((r) => setTimeout(r, DOING_FIRST_MS))]);
  return w.rows ?? [];
}
