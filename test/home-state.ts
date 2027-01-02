// What a kiwi home holds, as the tests read it on either kiwi: a seat's read marks and a room's
// cached log. The TS kiwi keeps them in files (cursors/<channel>/<seat>, <seat>.seen,
// cache/<room>.jsonl and .base); the Rust daemon (parity runs, KIWI_PARITY_BIN) keeps them in
// kiwi.db's cursors, seen, log and log_base tables, after importing those files once.
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fromWire, toWire } from "@kiwi/core/base-wire.ts";
import type { FoldBase } from "@kiwi/core/state.ts";

import { safe } from "../src/config/paths.ts";

function fromDb(home: string): Database | null {
  const path = join(home, "kiwi.db");
  if (!process.env["KIWI_PARITY_BIN"] || !existsSync(path)) return null;
  try {
    return new Database(path, { readonly: true });
  } catch {
    return null;
  }
}

/** The channel aliases with any marks in this home. */
export function markedChannels(home: string): string[] {
  const names = new Set<string>();
  if (existsSync(join(home, "cursors"))) for (const n of readdirSync(join(home, "cursors"))) names.add(n);
  const db = fromDb(home);
  if (db) {
    try {
      for (const r of db.query("SELECT DISTINCT channel FROM cursors").all() as { channel: string }[]) names.add(safe(r.channel));
    } catch {
      // a db without the table yet has no marks
    } finally {
      db.close();
    }
  }
  return [...names];
}

/** The seat's cursor as text ("" when it never read), and the seqs it marked read past it. */
export function readMarks(home: string, channel: string, who: string): { cursor: string; seen: number[] } {
  const path = join(home, "cursors", safe(channel), safe(who));
  let cursor = existsSync(path) ? readFileSync(path, "utf8").trim() : "";
  const seen = new Set(existsSync(`${path}.seen`) ? readFileSync(`${path}.seen`, "utf8").split(/\s+/).filter(Boolean).map(Number) : []);
  const db = fromDb(home);
  if (db) {
    try {
      const rows = db.query("SELECT channel, seq FROM cursors WHERE agent = ?1").all(who) as { channel: string; seq: number }[];
      const row = rows.find((r) => safe(r.channel) === safe(channel));
      if (row) cursor = String(row.seq);
      const seenRows = db.query("SELECT channel, seq FROM seen WHERE agent = ?1").all(who) as { channel: string; seq: number }[];
      for (const r of seenRows) if (safe(r.channel) === safe(channel)) seen.add(r.seq);
    } catch {
      // a db without the tables yet has no marks
    } finally {
      db.close();
    }
  }
  return { cursor, seen: [...seen] };
}

/** The room's cached log: how many messages it holds, and whether a fold base is kept under it. */
export function cachedLog(home: string, roomId: string, file: string): { lines: number; base: boolean } {
  const db = fromDb(home);
  if (!db) return { lines: existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0, base: existsSync(`${file}.base`) };
  try {
    const lines = (db.query("SELECT COUNT(*) AS n FROM log WHERE room = ?1").get(roomId) as { n: number }).n;
    const base = !!db.query("SELECT 1 FROM log_base WHERE room = ?1").get(roomId);
    return { lines, base };
  } finally {
    db.close();
  }
}

/** The kept base of a room, as `change` leaves it. The home's daemon has to be stopped. */
export function changeBase(home: string, roomId: string, change: (base: FoldBase) => FoldBase): void {
  if (!process.env["KIWI_PARITY_BIN"]) {
    const file = join(home, "cache", `${roomId}.jsonl.base`);
    writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, "utf8")) as FoldBase)));
    return;
  }
  const db = new Database(join(home, "kiwi.db"));
  try {
    const { base } = db.query("SELECT base FROM log_base WHERE room = ?1").get(roomId) as { base: string };
    db.query("UPDATE log_base SET base = ?2 WHERE room = ?1").run(roomId, JSON.stringify(toWire(change(fromWire(JSON.parse(base))))));
  } finally {
    db.close();
  }
}

export function cachedRows(home: string, roomId: string): { seqs: Set<number>; bytes: number } {
  const file = join(home, "cache", `${roomId}.jsonl`);
  const db = fromDb(home);
  if (db) {
    try {
      const rows = db.query("SELECT seq, length(CAST(msg AS BLOB)) AS bytes FROM log WHERE room = ?1").all(roomId) as { seq: number; bytes: number }[];
      return { seqs: new Set(rows.map((r) => r.seq)), bytes: rows.reduce((n, r) => n + r.bytes, 0) };
    } catch {
      // a db without the table yet has no cached messages
      return { seqs: new Set(), bytes: 0 };
    } finally {
      db.close();
    }
  }
  if (!existsSync(file)) return { seqs: new Set(), bytes: 0 };
  const text = readFileSync(file, "utf8");
  const seqs = new Set<number>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      seqs.add((JSON.parse(line) as { seq: number }).seq);
    } catch {
      // the listener is still writing this line
    }
  }
  return { seqs, bytes: Buffer.byteLength(text) };
}
