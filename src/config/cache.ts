import { whole } from "@kiwi/core/whole-text.ts";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AnswerMemory, BlobMemory } from "@kiwi/core/client.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { BLOB_ID_RE, knownOp, outgrown, type Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import { withLock } from "./file.ts";
import { savedIdentityKey, seatHere } from "./identities.ts";
import { home, safe, writePrivate } from "./paths.ts";

function lockedAt<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withLock(`${path}.lock`, fn);
}

const whileHere = (room: string, path: string, fn: () => void): void => lockedAt(path, () => void (seatHere(room) && fn()));

const recordsPath = (room: string) => join(home(), "records", `${safe(room)}.json`);
const answersDir = (room: string) => join(home(), "answers", safe(room));

export const fileRecordMemory = {
  get(room: string, pk: string): Member | null {
    try {
      return (JSON.parse(readFileSync(recordsPath(room), "utf8")) as Record<string, Member>)[pk] ?? null;
    } catch {
      return null;
    }
  },
  set(room: string, pk: string, m: Member): void {
    const path = recordsPath(room);
    whileHere(room, path, () => {
      let all: Record<string, Member> = {};
      try {
        all = JSON.parse(readFileSync(path, "utf8")) as Record<string, Member>;
      } catch {
        // First record for this room, or a torn file: start over (the relay serves them all again).
      }
      all[pk] = m;
      writePrivate(path, JSON.stringify(all));
    });
  },
};

export function forgetFetched(room: string): void {
  for (const path of [recordsPath(room), answersDir(room), blobDir(room)]) lockedAt(path, () => rmSync(path, { recursive: true, force: true }));
}

export const fileAnswerMemory: AnswerMemory = {
  get(room, what) {
    try {
      const kept = JSON.parse(readFileSync(join(answersDir(room), `${what}.json`), "utf8")) as { etag?: unknown; data?: unknown };
      return typeof kept.etag === "string" && kept.data && typeof kept.data === "object" ? { etag: kept.etag, data: kept.data } : null;
    } catch {
      return null;
    }
  },
  set(room, what, answer) {
    whileHere(room, answersDir(room), () => writePrivate(join(answersDir(room), `${what}.json`), JSON.stringify(answer)));
  },
};

const blobDir = (room: string) => join(home(), "cache", `${safe(room)}.blobs`);

const BLOB_CACHE_BYTES = 128 * 1024 ** 2;

function trimBlobs(dir: string, most: number): void {
  const files = readdirSync(dir)
    .filter((f) => BLOB_ID_RE.test(f))
    .flatMap((f) => {
      try {
        const s = statSync(join(dir, f));
        return [{ path: join(dir, f), size: s.size, used: s.mtimeMs }];
      } catch {
        return [];
      }
    });
  let total = files.reduce((n, f) => n + f.size, 0);
  if (total <= most) return;
  files.sort((a, b) => a.used - b.used);
  for (const f of files) {
    if (total <= most) return;
    rmSync(f.path, { force: true });
    total -= f.size;
  }
}

export function fileBlobs(most = BLOB_CACHE_BYTES): BlobMemory {
  return {
    get(room, id) {
      if (!BLOB_ID_RE.test(id)) return null;
      const path = join(blobDir(room), id);
      try {
        const blob = new Uint8Array(readFileSync(path));
        const now = new Date();
        utimesSync(path, now, now);
        return blob;
      } catch {
        return null;
      }
    },
    set(room, id, blob) {
      if (!BLOB_ID_RE.test(id)) return;
      try {
        whileHere(room, blobDir(room), () => {
          writePrivate(join(blobDir(room), id), blob);
          trimBlobs(blobDir(room), most);
        });
      } catch {
        // Only a cache: a blob not kept here is fetched from the relay again.
      }
    },
    drop(room, id) {
      if (!BLOB_ID_RE.test(id)) return;
      rmSync(join(blobDir(room), id), { force: true });
    },
  };
}

export const fileBlobMemory = fileBlobs();

export const docsDir = (roomId: string, name?: string): string => join(home(), "cache", `${safe(roomId)}.docs`, ...(name === undefined ? [] : [safe(name)]));

export function cachePath(roomId: string): string {
  return join(home(), "cache", `${roomId}.jsonl`);
}

const ASIDE = [
  ["", ".aside"],
  [".base", ".base.aside"],
] as const;

export type CacheChange =
  | { kind: "replay"; head: number; messages: readonly Message[] }
  | { kind: "merge"; messages: readonly Message[] }
  | { kind: "trim"; base: FoldBase }
  | { kind: "keepBase"; base: FoldBase }
  | { kind: "dropGapped"; first: number }
  | { kind: "dropWrong"; wrong: (base: FoldBase) => boolean };

export interface LoadedCache {
  log: Message[];
  base: FoldBase | null;
  aside: boolean;
  unopened: Unopened;
  mark: string;
}

export interface Piece {
  rows: readonly Message[];
  over: boolean;
  waiting: Unopened;
  settled: readonly number[];
  skipped: readonly number[];
}

type Begun = Piece & { n: number; mark: string };

export type Writer = Pick<Identity, "name" | "pk"> & { mark: string };

export const WAITS_BEHIND = 4_000;

export type Unopened = readonly (readonly [seq: number, epoch: number])[];

export type Noted = { kind: "noted"; covered: readonly number[] } | { kind: "damaged" } | { kind: "skipped" };

function asideFiles(roomId: string): { base: boolean; path: string }[] {
  const dir = join(home(), "cache");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const kept = ASIDE.find(([, to]) => name.startsWith(`${roomId}.jsonl${to}`));
    return kept ? [{ base: kept[0] === ".base", path: join(dir, name) }] : [];
  });
}

function freeName(path: string): string {
  let n = 0;
  while (existsSync(n ? `${path}.${n}` : path)) n++;
  return n ? `${path}.${n}` : path;
}

const isPrivate = (m: Message): boolean => !!m.sealed || m.ev?.op === "room.seal" || m.ev?.op === "room.msg";
const readable = (log: readonly Message[], base: FoldBase | null): boolean => log.some((m) => m.sealed) || !!base?.secret?.some(([, r]) => r.meta);
const holdsPrivate = (log: readonly Message[], base: FoldBase | null): boolean => !!base?.secret?.length || log.some(isPrivate);

const sizeOf = (path: string): string => String(statSync(path, { throwIfNoEntry: false })?.size ?? "-");
const written = (path: string): string => `${sizeOf(path)}:${sizeOf(`${path}.base`)}`;

function ours(path: string): boolean {
  const now = written(path);
  return now === "-:-" || (existsSync(`${path}.form`) && readFileSync(`${path}.form`, "utf8") === now);
}

function locked<T>(roomId: string, fn: (path: string) => T): T {
  const path = cachePath(roomId);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  return withLock(`${path}.lock`, () => {
    finishPiece(path);
    return fn(path);
  });
}

const readText = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

const mayWrite = (roomId: string, path: string, by?: Writer): boolean => (by ? savedIdentityKey(by.name, roomId) === by.pk && readText(`${path}.mark`) === by.mark : seatHere(roomId));

function writing<T>(roomId: string, by: Writer | undefined, left: T, fn: (path: string) => T): T {
  return locked(roomId, (path) => {
    if (!mayWrite(roomId, path, by)) return left;
    const trusted = ours(path);
    const done = fn(path);
    if (trusted) writePrivate(`${path}.form`, written(path));
    return done;
  });
}

const rowsOf = (messages: readonly Message[]): string => messages.map((m) => JSON.stringify(m)).join("\n") + (messages.length ? "\n" : "");

function writeLog(path: string, messages: readonly Message[]): void {
  writePrivate(path, rowsOf(messages));
  writePrivate(`${path}.seq`, String(messages.at(-1)?.seq ?? 0));
}

function moveAside(path: string, which: readonly ("" | ".base")[]): void {
  for (const [from, to] of ASIDE) if (which.includes(from) && existsSync(path + from)) renameSync(path + from, freeName(path + to));
  if (which.includes("")) rmSync(`${path}.seq`, { force: true });
}

export const outgrownCache = (cached: readonly Message[], base: FoldBase | null): boolean => cached.some((m) => m.newer !== undefined && knownOp(m.newer.op)) || (!!base && outgrown(base));

function removeSaved(path: string): void {
  if (savedBase(`${path}.base`) === UNREADABLE) moveAside(path, [".base"]);
  for (const end of ["", ".seq", ".base", ".form", ".unopened", ".skipped", ".piece"]) rmSync(path + end, { force: true });
}

function newMark(path: string): string {
  const mark = randomUUID();
  writePrivate(`${path}.mark`, mark);
  return mark;
}

export function loadCache(roomId: string): LoadedCache {
  const path = cachePath(roomId);
  if (["", ".base", ".unopened", ".piece"].every((end) => !existsSync(path + end))) return { log: [], base: null, aside: cacheAside(roomId), unopened: [], mark: readText(`${path}.mark`) };
  return locked(roomId, () => {
    const now = { log: parseLog(readText(path)).messages, base: baseAt(`${path}.base`) };
    if (holdsPrivate(now.log, now.base) && (!ours(path) || readable(now.log, now.base))) {
      const mark = newMark(path);
      moveAside(path, ["", ".base"]);
      rmSync(`${path}.form`, { force: true });
      return { log: [], base: null, aside: true, unopened: readUnopened(roomId) ?? [], mark };
    }
    const unopened = unopenedAt(path);
    if (unopened) {
      const past = coveredBy(now.base, unopened.keys());
      if (past.length) putWaiting(path, unopened, past);
      return { ...now, aside: cacheAside(roomId), unopened: [...unopened], mark: readText(`${path}.mark`) };
    }
    const mark = newMark(path);
    if (holdsPrivate(now.log, now.base)) moveAside(path, ["", ".base"]);
    removeSaved(path);
    return { log: [], base: null, aside: cacheAside(roomId), unopened: [], mark };
  });
}

export const cacheAside = (roomId: string): boolean => asideFiles(roomId).length > 0;

export function changeCache(roomId: string, change: CacheChange, by?: Writer): boolean {
  return writing(roomId, by, false, (path) => {
    const base = savedBase(`${path}.base`);
    if (base === UNREADABLE) return false;
    const log = parseLog(readText(path)).messages;
    const aside = asideFiles(roomId);
    const guarded = aside.length > 0 || holdsPrivate(log, base);
    const putBase = (next: FoldBase): void => {
      if ((base?.n ?? 0) >= next.n) return;
      if (readable([], base) || (holdsPrivate([], base) && !ours(path))) moveAside(path, [".base"]);
      const skipped = skippedAt(path, base?.n ?? 0).filter((seq) => seq > next.n);
      writePrivate(`${path}.base`, JSON.stringify(next));
      putSkipped(path, next.n, skipped);
    };
    const dropBase = (): true => {
      if (guarded) moveAside(path, [".base"]);
      for (const end of [".base", ".skipped"]) rmSync(path + end, { force: true });
      return true;
    };
    switch (change.kind) {
      case "replay": {
        const waiting = unopenedAt(path);
        const past = (seq: number): boolean => seq > change.head;
        if (!waiting || past(base?.n ?? 0) || log.some((m) => past(m.seq)) || [...waiting.keys()].some(past)) return false;
        if (guarded && !covers(change.head, change.messages, [{ base: false, path }, { base: true, path: `${path}.base` }, ...aside])) return false;
        writeLog(path, change.messages);
        for (const f of [`${path}.base`, `${path}.skipped`, ...aside.map((a) => a.path)]) rmSync(f, { force: true });
        writePrivate(`${path}.form`, written(path));
        putWaiting(
          path,
          waiting,
          change.messages.map((m) => m.seq),
        );
        return true;
      }
      case "merge":
        mergeRows(path, base, log, change.messages, guarded);
        return true;
      case "trim": {
        if (log.some((m) => m.seq <= change.base.n && isPrivate(m))) return false;
        const waiting = unopenedAt(path);
        if (!waiting) return false;
        const expired = (log.at(-1)?.seq ?? 0) - WAITS_BEHIND;
        const passed = coveredBy(change.base, waiting.keys());
        if (passed.some((seq) => seq >= expired)) return false;
        putBase(change.base);
        const kept = log.filter((m) => m.seq > change.base.n);
        if (kept.length < log.length) writePrivate(path, rowsOf(kept));
        if (passed.length) putWaiting(path, waiting, passed);
        return true;
      }
      case "keepBase":
        putBase(change.base);
        return true;
      case "dropGapped": {
        const waiting = unopenedAt(path);
        if (!waiting) return false;
        const n = base?.n ?? 0;
        const known = new Set([...log.map((m) => m.seq), ...waiting.keys(), ...skippedAt(path, n)]);
        for (let seq = n + 1; seq < change.first; seq++) if (!known.has(seq)) return dropBase();
        return true;
      }
      case "dropWrong":
        return !!base && change.wrong(base) && dropBase();
      default:
        return change satisfies never;
    }
  });
}

function mergeRows(path: string, base: FoldBase | null, log: readonly Message[], messages: readonly Message[], guarded: boolean): void {
  const n = base?.n ?? 0;
  const rows = new Map(messages.flatMap((m) => (m.seq > n ? [[m.seq, m] as const] : [])));
  if (guarded && log.some((m) => rows.has(m.seq) && !sameMessage(m, rows.get(m.seq)))) writePrivate(freeName(`${path}.aside`), rowsOf(log));
  for (const m of log) if (!rows.has(m.seq)) rows.set(m.seq, m);
  writeLog(
    path,
    [...rows.values()].sort((a, b) => a.seq - b.seq),
  );
}

function skippedAt(path: string, n: number): number[] {
  try {
    const [of, seqs] = JSON.parse(readText(`${path}.skipped`)) as [number, number[]];
    return n > 0 && of === n ? seqs.filter(Number.isSafeInteger) : [];
  } catch {
    // Missing or damaged: a skipped number then looks like a hole, and the history is fetched again.
    return [];
  }
}

function putSkipped(path: string, n: number, seqs: readonly number[]): void {
  if (n > 0 && seqs.length) writePrivate(`${path}.skipped`, JSON.stringify([n, [...new Set(seqs)].sort((a, b) => a - b)]));
  else rmSync(`${path}.skipped`, { force: true });
}

function begunAt(file: string): Begun | null {
  try {
    return JSON.parse(readText(file)) as Begun;
  } catch {
    // Damaged: nothing of it is used, and what it held is fetched again.
    return null;
  }
}

function finishPiece(path: string): void {
  const file = `${path}.piece`;
  if (!existsSync(file)) return;
  const begun = begunAt(file);
  const base = savedBase(`${path}.base`);
  if (base === UNREADABLE) return;
  const waiting = unopenedAt(path);
  if (waiting && begun && begun.n === (base?.n ?? 0) && begun.mark === readText(`${path}.mark`)) {
    const trusted = ours(path);
    if (begun.rows.length) {
      const log = parseLog(readText(path)).messages;
      const here = new Set(log.map((m) => m.seq));
      const rows = begun.over ? begun.rows : begun.rows.filter((m) => !here.has(m.seq));
      const guarded = asideFiles(basename(path, ".jsonl")).length > 0 || holdsPrivate(log, base);
      mergeRows(path, base, log, rows, guarded);
    }
    for (const [seq, e] of begun.waiting) waiting.set(seq, e);
    putWaiting(path, waiting, [...begun.settled, ...coveredBy(base, waiting.keys())]);
    const skipped = begun.skipped.filter((seq) => seq > begun.n);
    if (skipped.length) putSkipped(path, begun.n, [...skippedAt(path, begun.n), ...skipped]);
    if (trusted) writePrivate(`${path}.form`, written(path));
  }
  rmSync(file, { force: true });
}

export function savePiece(roomId: string, piece: Piece, by?: Writer): Noted {
  return locked(roomId, (path) => {
    if (!mayWrite(roomId, path, by)) return { kind: "skipped" };
    const base = savedBase(`${path}.base`);
    if (base === UNREADABLE || !unopenedAt(path)) return { kind: "damaged" };
    const begun: Begun = { ...piece, n: base?.n ?? 0, mark: readText(`${path}.mark`) };
    writePrivate(`${path}.piece`, JSON.stringify(begun));
    finishPiece(path);
    return {
      kind: "noted",
      covered: coveredBy(
        base,
        piece.waiting.map(([seq]) => seq),
      ),
    };
  });
}

export function clearOutgrown(roomId: string, by?: Writer): string | null {
  return writing(roomId, by, null, (path) => {
    const log = parseLog(readText(path)).messages;
    const base = savedBase(`${path}.base`);
    if (base === UNREADABLE) return null;
    if (asideFiles(roomId).length || holdsPrivate(log, base) || !outgrownCache(log, base)) return null;
    const mark = newMark(path);
    writeLog(path, []);
    rmSync(`${path}.base`, { force: true });
    return mark;
  });
}

const coveredBy = (base: FoldBase | null, seqs: Iterable<number>): number[] => [...seqs].filter((seq) => seq <= (base?.n ?? 0));

const unopenedAt = (path: string): Map<number, number> | null => {
  const file = `${path}.unopened`;
  if (!existsSync(file)) return new Map();
  try {
    const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
    const pairs = Array.isArray(kept) ? kept.filter((k): k is [number, number] => Array.isArray(k) && k.length === 2 && k.every(Number.isSafeInteger)) : null;
    return pairs && Array.isArray(kept) && pairs.length === kept.length ? new Map(pairs) : null;
  } catch {
    // A damaged note: which messages wait is unknown, so the caller fetches the history again.
    return null;
  }
};

export function readUnopened(roomId: string): Unopened | null {
  const waiting = unopenedAt(cachePath(roomId));
  return waiting && [...waiting];
}

function putWaiting(path: string, kept: Map<number, number>, gone: readonly number[]): void {
  for (const seq of gone) kept.delete(seq);
  if (kept.size) writePrivate(`${path}.unopened`, JSON.stringify([...kept].sort(([a], [b]) => a - b)));
  else rmSync(`${path}.unopened`, { force: true });
}

export function forgetCache(roomId: string): boolean {
  if (!existsSync(join(home(), "cache"))) return false;
  return locked(roomId, (path) => {
    const [log, base] = [parseLog(readText(path)).messages, baseAt(`${path}.base`)];
    if (readable(log, base) || (holdsPrivate(log, base) && !ours(path))) moveAside(path, ["", ".base"]);
    removeSaved(path);
    rmSync(`${path}.mark`, { force: true });
    return asideFiles(roomId).length > 0;
  });
}

const relayTime = (m: Message): number => m.rts ?? m.ts;

const sameMessage = (saved: Message, row: Message | undefined): boolean => !!row && saved.pk === row.pk && (row.ev?.op === "room.msg" ? relayTime(saved) === relayTime(row) : saved.id === row.id);

function covers(head: number, messages: readonly Message[], saved: readonly { base: boolean; path: string }[]): boolean {
  const rows = new Map(messages.map((m) => [m.seq, m]));
  const hasAll = (kept: readonly Message[]) => kept.every((m) => sameMessage(m, rows.get(m.seq)));
  return saved.every((f) => {
    if (!existsSync(f.path)) return true;
    if (!f.base) return hasAll(parseLog(readText(f.path)).messages);
    const base = baseAt(f.path);
    return !!base && base.n <= head && hasAll(base.asks);
  });
}

function parseLog(text: string): { messages: Message[]; lines: number } {
  const bySeq = new Map<number, Message>();
  let lines = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    lines++;
    try {
      const m = whole(JSON.parse(line) as Message);
      bySeq.set(m.seq, m);
    } catch {
      // A torn final line from a crash mid-write; the next sync refetches it.
    }
  }
  return { messages: [...bySeq.values()].sort((a, b) => a.seq - b.seq), lines };
}

export function readCache(roomId: string): Message[] {
  const { messages, lines } = parseLog(readText(cachePath(roomId)));
  if (lines > messages.length) writing(roomId, undefined, undefined, (path) => writeLog(path, parseLog(readText(path)).messages));
  return messages;
}

export function appendCache(roomId: string, messages: Message[], by?: Writer): boolean {
  if (!messages.length) return true;
  return writing(roomId, by, false, (path) => {
    const last = existsSync(`${path}.seq`) ? Number(readFileSync(`${path}.seq`, "utf8")) || 0 : 0;
    const n = baseEnd(`${path}.base`);
    if (n === null) return false;
    const above = messages.filter((m) => m.seq > n);
    const fresh = above.filter((m) => m.seq > last);
    if (fresh.length < above.length) {
      const log = parseLog(readText(path)).messages;
      const here = new Set(log.map((m) => m.seq));
      const missing = above.filter((m) => m.seq <= last && !here.has(m.seq));
      if (missing.length) {
        writeLog(
          path,
          [...log, ...missing, ...fresh].sort((a, b) => a.seq - b.seq),
        );
        return true;
      }
    }
    if (!fresh.length) return true;
    appendFileSync(path, rowsOf(fresh), { mode: 0o600 });
    writePrivate(`${path}.seq`, String(fresh.at(-1)!.seq));
    return true;
  });
}

const UNREADABLE = "unreadable";

function savedBase(path: string): FoldBase | null | typeof UNREADABLE {
  let text: string;
  try {
    text = readText(path);
  } catch {
    // There, but unreadable just now: nobody may treat it as gone.
    return UNREADABLE;
  }
  try {
    return whole(JSON.parse(text) as FoldBase);
  } catch {
    // Missing or torn: there is no base to read here.
    return null;
  }
}

function baseAt(path: string): FoldBase | null {
  const base = savedBase(path);
  return base === UNREADABLE ? null : base;
}

const baseEnds = new Map<string, { file: string; n: number }>();

function baseEnd(path: string): number | null {
  try {
    const now = statSync(path, { throwIfNoEntry: false, bigint: true });
    if (!now) return 0;
    const file = `${now.ino}:${now.size}:${now.mtimeNs}:${now.ctimeNs}`;
    const known = baseEnds.get(path);
    if (known?.file === file) return known.n;
    const n = endIn(readFileSync(path, "utf8"));
    if (n !== null) baseEnds.set(path, { file, n });
    return n ?? 0;
  } catch {
    // There, but unreadable just now: the caller waits and tries again.
    return null;
  }
}

function endIn(text: string): number | null {
  try {
    const base: unknown = JSON.parse(text);
    const n = base && typeof base === "object" && "n" in base ? base.n : null;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    // Torn: it names no end.
    return null;
  }
}

export function readBase(roomId: string): FoldBase | null {
  return baseAt(`${cachePath(roomId)}.base`);
}
