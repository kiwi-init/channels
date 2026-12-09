import { serveSearch } from "./search-serve.ts";
import { bunSql } from "./sqlite-bun.ts";
import { chooseSql } from "./sqlite.ts";

chooseSql(bunSql);
serveSearch();
