import { serveSearch } from "../../desktop/src/search-serve.ts";
import { chooseSql } from "../../desktop/src/sqlite.ts";
import { bunSql } from "./bun-sqlite.ts";

chooseSql(bunSql);
serveSearch();
