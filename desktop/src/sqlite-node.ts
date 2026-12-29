import { DatabaseSync } from "node:sqlite";

import type { Db, Sql, SqlValue, Stmt } from "./sqlite.ts";

function wrap(db: DatabaseSync): Db {
  return {
    exec: (text) => db.exec(text),
    prepare: (text): Stmt => {
      const st = db.prepare(text);
      return {
        run: (...params) => void st.run(...params),
        get: <T>(...params: SqlValue[]) => (st.get(...params) as T | undefined) ?? null,
        all: <T>(...params: SqlValue[]) => st.all(...params) as T[],
      };
    },
    serialize: () => db.serialize(),
    close: () => db.close(),
  };
}

export const nodeSql: Sql = {
  open: (bytes) => {
    const db = new DatabaseSync(":memory:");
    if (bytes) db.deserialize(bytes);
    return wrap(db);
  },
};

export const openFile = (file: string): Db => wrap(new DatabaseSync(file));
