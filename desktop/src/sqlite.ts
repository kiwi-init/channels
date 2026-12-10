export type SqlValue = string | number | bigint | null | Uint8Array;

export interface Stmt {
  run(...params: SqlValue[]): void;
  get<T>(...params: SqlValue[]): T | null;
  all<T>(...params: SqlValue[]): T[];
}

export interface Db {
  exec(sql: string): void;
  prepare(sql: string): Stmt;
  serialize(): Uint8Array;
  close(): void;
}

export interface Sql {
  open(bytes?: Uint8Array<ArrayBuffer>): Db;
}

let engine: Sql | null = null;

export const chooseSql = (next: Sql): void => void (engine = next);

export function sql(): Sql {
  if (!engine) throw new Error("no SQLite engine was chosen for this process");
  return engine;
}

export function inTransaction(db: Db, fn: () => void): void {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    // The rows written so far go back with the transaction; the caller still sees why.
    db.exec("ROLLBACK");
    throw e;
  }
}
