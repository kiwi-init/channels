import { Database } from "bun:sqlite";

import type { Db, Sql, SqlValue, Stmt } from "../../desktop/src/sqlite.ts";

function wrap(db: Database): Db {
  return {
    exec: (text) => void db.run(text),
    prepare: (text): Stmt => {
      const st = db.prepare<unknown, SqlValue[]>(text);
      return {
        run: (...params) => void st.run(...params),
        get: <T>(...params: SqlValue[]) => (st.get(...params) as T | null) ?? null,
        all: <T>(...params: SqlValue[]) => st.all(...params) as T[],
      };
    },
    serialize: () => db.serialize(),
    close: () => db.close(),
  };
}

export const bunSql: Sql = { open: (bytes) => wrap(bytes ? Database.deserialize(bytes) : new Database(":memory:")) };
