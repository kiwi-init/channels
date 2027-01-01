import { b64url } from "@kiwi/core/bytes.ts";
import type { Message } from "@kiwi/core/protocol.ts";

import type { FoldInputs, IndexHit, SearchAsk, SearchCalls, Searched, SearchOp, SearchReply } from "./search-types.ts";

export interface SearchWorker {
  postMessage(ask: SearchAsk): void;
  terminate(): void;
  onReply(fn: (reply: SearchReply) => void): void;
  onExit(fn: (why: string) => void): void;
}

export interface IndexFile {
  file: string;
  key: string;
  roomId: string;
}

class WorkerGone extends Error {}

export interface SearchPlace {
  file(name: string): string;
  remove(file: string): Promise<void>;
  spawn(): SearchWorker;
  trouble(text: string): void;
}

export async function indexKey(sk: string, roomId: string): Promise<string> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(sk), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: enc.encode(roomId), info: enc.encode("kiwi-search-index") }, base, 256);
  return b64url(new Uint8Array(bits));
}

const IDLE_MS = 60_000;
const SAVE_MS = 30_000;
export const MAX_ENDS = 3;
export const ENDS_WITHIN_MS = 3_600_000;

type Args<K extends SearchOp> = SearchCalls[K]["args"];

export class SearchHost {
  private worker: SearchWorker | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { code: string; op: SearchOp; done: (v: SearchCalls[SearchOp]["value"]) => void; fail: (e: Error) => void }>();
  private readonly files = new Map<string, IndexFile>();
  private readonly loaded = new Map<string, Promise<number>>();
  private readonly idle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly saves = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ends = new Map<string, number[]>();

  constructor(
    private readonly spawn: () => SearchWorker,
    private readonly trouble: (text: string) => void,
    private readonly idleMs = IDLE_MS,
    private readonly saveMs = SAVE_MS,
  ) {}

  open(code: string, at: IndexFile): Promise<number> {
    const had = this.files.get(code);
    if (!had || had.file !== at.file || had.key !== at.key || had.roomId !== at.roomId) this.loaded.delete(code);
    this.files.set(code, at);
    const ready = this.ready(code);
    void ready.then(
      () => {
        if (!this.idle.has(code)) this.touch(code);
      },
      () => null,
    );
    return ready;
  }

  async feed(code: string, messages: Message[], inputs: FoldInputs, from: number): Promise<number> {
    const { through } = await this.call(code, "feed", { messages, inputs, from });
    this.saveSoon(code);
    return through;
  }

  async search(code: string, query: string, rooms: string[], limit: number, head: number): Promise<Searched> {
    const out = await this.call(code, "search", { query, rooms, limit }).catch((e: unknown) => {
      if (e instanceof WorkerGone) return null;
      throw e;
    });
    if (!out) return { state: "indexing", hits: [], through: 0 };
    return { state: out.through >= head ? "ready" : "indexing", hits: out.hits, through: out.through };
  }

  async around(code: string, seq: number, rooms: string[], span: number): Promise<IndexHit[] | null> {
    const out = await this.call(code, "around", { seq, rooms, span }).catch((e: unknown) => {
      if (e instanceof WorkerGone) return null;
      throw e;
    });
    return out ? out.hits : null;
  }

  async dropRoom(code: string, room: string): Promise<void> {
    await this.call(code, "dropRoom", { room });
  }

  async forget(code: string): Promise<void> {
    if (this.worker) await this.send(code, "forget", {}).catch(() => null);
    this.files.delete(code);
    this.loaded.delete(code);
    this.ends.delete(code);
    this.stopIdle(code);
    this.stopSave(code);
    this.retire();
  }

  async close(): Promise<void> {
    const codes = [...this.loaded.keys()];
    this.loaded.clear();
    if (this.worker) await Promise.all(codes.map((code) => this.send(code, "unload", {}).catch(() => null)));
    this.stop();
  }

  stop(): void {
    this.worker?.terminate();
    this.gone("stopped");
    for (const t of this.idle.values()) clearTimeout(t);
    this.idle.clear();
  }

  private ready(code: string): Promise<number> {
    if (this.lately(code).length >= MAX_ENDS) return Promise.reject(new Error(`this channel's search index ended the search worker ${MAX_ENDS} times within an hour, so it rests for now`));
    let p = this.loaded.get(code);
    if (!p) {
      const at = this.files.get(code);
      if (!at) return Promise.reject(new Error("this channel's search index isn't open"));
      p = this.send(code, "open", at).then((v) => v.through);
      p.catch(() => this.loaded.delete(code));
      this.loaded.set(code, p);
    }
    return p;
  }

  private async call<K extends SearchOp>(code: string, op: K, args: Args<K>): Promise<SearchCalls[K]["value"]> {
    this.stopIdle(code);
    try {
      await this.ready(code);
      return await this.send(code, op, args);
    } finally {
      this.touch(code);
    }
  }

  private send<K extends SearchOp>(code: string, op: K, args: Args<K>): Promise<SearchCalls[K]["value"]> {
    const w = this.alive();
    const id = this.nextId++;
    return new Promise<SearchCalls[K]["value"]>((done, fail) => {
      this.pending.set(id, { code, op, done: done as (v: SearchCalls[SearchOp]["value"]) => void, fail });
      w.postMessage({ id, op, code, ...args } as SearchAsk);
    });
  }

  private alive(): SearchWorker {
    if (this.worker) return this.worker;
    const w = this.spawn();
    w.onReply((r) => {
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id);
      if (r.ok) p.done(r.value);
      else p.fail(new Error(r.error));
    });
    w.onExit((why) => {
      if (this.worker !== w) return;
      this.noteEnd(why);
      this.gone(why);
    });
    this.worker = w;
    return w;
  }

  private noteEnd(why: string): void {
    const at = this.pending.values().next().value;
    if (!at) return this.trouble(`the search worker ended while it had nothing to do: ${why}`);
    const ends = [...this.lately(at.code), Date.now()];
    this.ends.set(at.code, ends);
    const rests = ends.length >= MAX_ENDS ? ", so this channel's search index rests until fewer of them are an hour old" : "";
    this.trouble(`the search worker ended during "${at.op}", ${ends.length} of ${MAX_ENDS} times within an hour for this channel${rests}: ${why}`);
  }

  private lately(code: string): number[] {
    return (this.ends.get(code) ?? []).filter((at) => Date.now() - at < ENDS_WITHIN_MS);
  }

  private gone(why: string): void {
    this.worker = null;
    this.loaded.clear();
    for (const t of this.saves.values()) clearTimeout(t);
    this.saves.clear();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.fail(new WorkerGone(`the search worker stopped: ${why}`));
  }

  private retire(): void {
    const w = this.worker;
    if (!w || this.loaded.size || this.pending.size) return;
    this.worker = null;
    w.terminate();
  }

  private unload(code: string): void {
    this.stopSave(code);
    if (!this.loaded.has(code) || !this.worker) return this.retire();
    this.loaded.delete(code);
    void this.send(code, "unload", {})
      .catch(() => null)
      .then(() => this.retire());
  }

  private saveSoon(code: string): void {
    if (this.saves.has(code)) return;
    this.saves.set(
      code,
      setTimeout(() => {
        this.saves.delete(code);
        if (this.worker && this.loaded.has(code)) void this.send(code, "save", {}).catch(() => null);
      }, this.saveMs),
    );
  }

  private stopSave(code: string): void {
    const t = this.saves.get(code);
    if (t) clearTimeout(t);
    this.saves.delete(code);
  }

  private touch(code: string): void {
    this.stopIdle(code);
    this.idle.set(
      code,
      setTimeout(() => {
        this.idle.delete(code);
        this.unload(code);
      }, this.idleMs),
    );
  }

  private stopIdle(code: string): void {
    const t = this.idle.get(code);
    if (t) clearTimeout(t);
    this.idle.delete(code);
  }
}
