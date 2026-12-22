import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { AnswerMemory, BlobMemory } from "@kiwi/core/client.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { BLOB_ID_RE, type Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import { withLock } from "./file.ts";
import { home, safe, writePrivate } from "./paths.ts";

export const fileRecordMemory = {
  get(room: string, pk: string): Member | null {
    try {
      return (JSON.parse(readFileSync(join(home(), "records", `${safe(room)}.json`), "utf8")) as Record<string, Member>)[pk] ?? null;
    } catch {
      return null;
    }
  },
  set(room: string, pk: string, m: Member): void {
    const path = join(home(), "records", `${safe(room)}.json`);
    mkdirSync(join(home(), "records"), { recursive: true, mode: 0o700 });
    withLock(`${path}.lock`, () => {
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

export const fileAnswerMemory: AnswerMemory = {
  get(room, what) {
    try {
      const kept = JSON.parse(readFileSync(join(home(), "answers", safe(room), `${what}.json`), "utf8")) as { etag?: unknown; data?: unknown };
      return typeof kept.etag === "string" && kept.data && typeof kept.data === "object" ? { etag: kept.etag, data: kept.data } : null;
    } catch {
      return null;
    }
  },
  set(room, what, answer) {
    writePrivate(join(home(), "answers", safe(room), `${what}.json`), JSON.stringify(answer));
  },
};

export const blobDir = (room: string) => join(home(), "cache", `${safe(room)}.blobs`);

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
        writePrivate(join(blobDir(room), id), blob);
        trimBlobs(blobDir(room), most);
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

const CACHE_FORM = "sealed";
const ASIDE = [
  ["", ".aside"],
  [".base", ".base.aside"],
] as const;

function asideFiles(roomId: string): { base: boolean; path: string }[] {
  const dir = join(home(), "cache");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const kept = ASIDE.find(([, to]) => name.startsWith(`${roomId}.jsonl${to}`));
    return kept ? [{ base: kept[0] === ".base", path: join(dir, name) }] : [];
  });
}

function setAside(from: string, to: string): void {
  let n = 0;
  while (existsSync(n ? `${to}.${n}` : to)) n++;
  renameSync(from, n ? `${to}.${n}` : to);
}

const holdsPrivate = (log: readonly Message[], base: FoldBase | null): boolean => !!base?.secret?.length || log.some((m) => m.sealed || m.ev?.op === "room.seal" || m.ev?.op === "room.msg");

export function cacheAside(roomId: string): boolean {
  const path = cachePath(roomId);
  const aside = () => asideFiles(roomId).length > 0;
  if (existsSync(`${path}.form`)) return aside();
  const [log, base] = [readCache(roomId), readBase(roomId)];
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  return withLock(`${path}.lock`, () => {
    if (existsSync(`${path}.form`)) return aside();
    if (holdsPrivate(log, base)) {
      for (const [from, to] of ASIDE) if (existsSync(path + from)) setAside(path + from, path + to);
      rmSync(`${path}.seq`, { force: true });
    }
    writePrivate(`${path}.form`, CACHE_FORM);
    return aside();
  });
}

export function forgetCache(roomId: string): boolean {
  const path = cachePath(roomId);
  const [log, base] = [readCache(roomId), readBase(roomId)];
  const readable = log.some((m) => m.sealed) || !!base?.secret?.some(([, r]) => r.meta);
  if (readable) for (const [from, to] of ASIDE) if (existsSync(path + from)) setAside(path + from, path + to);
  for (const end of ["", ".seq", ".base", ".form"]) rmSync(path + end, { force: true });
  return asideFiles(roomId).length > 0;
}

const relayTime = (m: Message): number => m.rts ?? m.ts;

const sameMessage = (saved: Message, row: Message | undefined): boolean => !!row && saved.pk === row.pk && (row.ev?.op === "room.msg" ? relayTime(saved) === relayTime(row) : saved.id === row.id);

function covers(roomId: string, head: number, messages: readonly Message[]): boolean {
  const rows = new Map(messages.map((m) => [m.seq, m]));
  const hasAll = (saved: readonly Message[]) => saved.every((m) => sameMessage(m, rows.get(m.seq)));
  const path = cachePath(roomId);
  const saved = [{ base: false, path }, { base: true, path: `${path}.base` }, ...asideFiles(roomId)].filter((f) => existsSync(f.path));
  return saved.every((f) => {
    if (!f.base) return hasAll(parseLog(readFileSync(f.path, "utf8")).messages);
    const base = baseAt(f.path);
    return !!base && base.n <= head && hasAll(base.asks);
  });
}

export function restoreCache(roomId: string, head: number, messages: Message[]): boolean {
  if (!covers(roomId, head, messages)) return false;
  dropBase(roomId);
  replaceCache(roomId, messages);
  for (const { path } of asideFiles(roomId)) rmSync(path, { force: true });
  return true;
}

function parseLog(text: string): { messages: Message[]; lines: number } {
  const bySeq = new Map<number, Message>();
  let lines = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    lines++;
    try {
      const m = JSON.parse(line) as Message;
      bySeq.set(m.seq, m);
    } catch {
      // A torn final line from a crash mid-write; the next sync refetches it.
    }
  }
  return { messages: [...bySeq.values()].sort((a, b) => a.seq - b.seq), lines };
}

export function readCache(roomId: string): Message[] {
  const path = cachePath(roomId);
  if (!existsSync(path)) return [];
  const { messages, lines } = parseLog(readFileSync(path, "utf8"));
  if (lines > messages.length) {
    withLock(`${path}.lock`, () => {
      writePrivate(path, messages.map((m) => JSON.stringify(m)).join("\n") + (messages.length ? "\n" : ""));
      writePrivate(`${path}.seq`, String(messages.at(-1)?.seq ?? 0));
    });
  }
  return messages;
}

export function appendCache(roomId: string, messages: Message[]): void {
  if (!messages.length) return;
  const path = cachePath(roomId);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    const last = existsSync(`${path}.seq`) ? Number(readFileSync(`${path}.seq`, "utf8")) || 0 : 0;
    const fresh = messages.filter((m) => m.seq > last);
    if (!fresh.length) return;
    appendFileSync(path, fresh.map((m) => JSON.stringify(m)).join("\n") + "\n", { mode: 0o600 });
    writePrivate(`${path}.seq`, String(fresh.at(-1)!.seq));
  });
}

export function replaceCache(roomId: string, messages: Message[]): void {
  const path = cachePath(roomId);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    writePrivate(path, messages.map((m) => JSON.stringify(m)).join("\n") + (messages.length ? "\n" : ""));
    writePrivate(`${path}.seq`, String(messages.at(-1)?.seq ?? 0));
  });
}

export function trimCache(roomId: string, base: FoldBase): number {
  const path = cachePath(roomId);
  if (!existsSync(path)) return 0;
  return withLock(`${path}.lock`, () => {
    if ((readBase(roomId)?.n ?? 0) < base.n) writePrivate(`${path}.base`, JSON.stringify(base));
    const kept: string[] = [];
    let dropped = 0;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        if ((JSON.parse(line) as Message).seq > base.n) kept.push(line);
        else dropped++;
      } catch {
        // A torn line: dropped with the rest, the next sync refetches what it held.
        dropped++;
      }
    }
    if (dropped) writePrivate(path, kept.join("\n") + (kept.length ? "\n" : ""));
    return dropped;
  });
}

function baseAt(path: string): FoldBase | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FoldBase;
  } catch {
    // Missing or torn: there is no base to read here.
    return null;
  }
}

export function readBase(roomId: string): FoldBase | null {
  return baseAt(`${cachePath(roomId)}.base`);
}

export function dropBase(roomId: string): void {
  rmSync(`${cachePath(roomId)}.base`, { force: true });
}

export function keepBase(roomId: string, base: FoldBase): void {
  const path = cachePath(roomId);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  withLock(`${path}.lock`, () => {
    if ((readBase(roomId)?.n ?? 0) >= base.n) return;
    writePrivate(`${path}.base`, JSON.stringify(base));
  });
}
