import type { IndexHit } from "./search-types.ts";
import { inTransaction, sql, type Db } from "./sqlite.ts";

export interface IndexedRow {
  seq: number;
  room: string;
  from: string;
  text: string;
  at: number;
}

export interface IndexStamp {
  rules: number;
  ops: number;
  from: number;
  through: number;
  schema: number;
}

export const INDEX_SCHEMA = 2;

const SCHEMA = [
  "CREATE VIRTUAL TABLE IF NOT EXISTS hits USING fts5(body, who, room UNINDEXED, at UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
];

const MAX_TERMS = 12;

function matchQuery(query: string): string | null {
  const terms = query
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 0)
    .slice(0, MAX_TERMS);
  return terms.length ? terms.map((t) => `"${t}"*`).join(" ") : null;
}

export class SearchIndex {
  private constructor(private readonly db: Db) {
    for (const text of SCHEMA) db.exec(text);
  }

  static empty(): SearchIndex {
    return new SearchIndex(sql().open());
  }

  static from(bytes: Uint8Array<ArrayBuffer>): SearchIndex | null {
    try {
      const index = new SearchIndex(sql().open(bytes));
      return index.stamp() ? index : (index.close(), null);
    } catch {
      // A file that doesn't open as an index is rebuilt from the archive instead.
      return null;
    }
  }

  stamp(): IndexStamp | null {
    const raw = this.get("stamp");
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<IndexStamp>;
    return Number.isSafeInteger(s.rules) && Number.isSafeInteger(s.ops) && Number.isSafeInteger(s.from) && Number.isSafeInteger(s.through) && Number.isSafeInteger(s.schema)
      ? { rules: s.rules!, ops: s.ops!, from: s.from!, through: s.through!, schema: s.schema! }
      : null;
  }

  setStamp(stamp: IndexStamp): void {
    this.set("stamp", JSON.stringify(stamp));
  }

  get(k: string): string | null {
    return this.db.prepare("SELECT v FROM meta WHERE k = ?").get<{ v: string }>(k)?.v ?? null;
  }

  set(k: string, v: string): void {
    this.db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  put(rows: readonly IndexedRow[]): void {
    const drop = this.db.prepare("DELETE FROM hits WHERE rowid = ?");
    const add = this.db.prepare("INSERT INTO hits (rowid, body, who, room, at) VALUES (?, ?, ?, ?, ?)");
    inTransaction(this.db, () => {
      for (const r of rows) {
        drop.run(r.seq);
        if (r.text.trim()) add.run(r.seq, r.text, r.from, r.room, r.at);
      }
    });
  }

  drop(seqs: readonly number[]): void {
    const drop = this.db.prepare("DELETE FROM hits WHERE rowid = ?");
    inTransaction(this.db, () => {
      for (const seq of seqs) drop.run(seq);
    });
  }

  retext(seq: number, text: string): void {
    if (text.trim()) this.db.prepare("UPDATE hits SET body = ? WHERE rowid = ?").run(text, seq);
    else this.drop([seq]);
  }

  dropRoom(room: string): void {
    this.db.prepare("DELETE FROM hits WHERE room = ?").run(room);
  }

  search(query: string, rooms: readonly string[], limit: number): IndexHit[] {
    const match = matchQuery(query);
    if (!match || !rooms.length) return [];
    const marks = rooms.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT rowid AS seq, rank, room, who AS "from", body AS text, at FROM hits WHERE hits MATCH ? AND room IN (${marks}) ORDER BY rank, rowid DESC LIMIT ?`)
      .all<IndexHit>(match, ...rooms, Math.max(1, Math.min(limit, 500)));
  }

  around(seq: number, rooms: readonly string[], span: number): IndexHit[] {
    if (!rooms.length) return [];
    const marks = rooms.map(() => "?").join(", ");
    const wide = Math.max(1, Math.min(span, 500));
    return this.db
      .prepare(`SELECT rowid AS seq, 0 AS rank, room, who AS "from", body AS text, at FROM hits WHERE rowid BETWEEN ? AND ? AND room IN (${marks}) ORDER BY rowid`)
      .all<IndexHit>(seq - wide, seq + wide, ...rooms);
  }

  rows(): { seq: number; room: string; text: string }[] {
    return this.db.prepare("SELECT rowid AS seq, room, body AS text FROM hits ORDER BY rowid").all<{ seq: number; room: string; text: string }>();
  }

  count(): number {
    return this.db.prepare("SELECT COUNT(*) AS n FROM hits").get<{ n: number }>()?.n ?? 0;
  }

  bytes(): Uint8Array {
    return this.db.serialize();
  }

  close(): void {
    this.db.close();
  }
}
