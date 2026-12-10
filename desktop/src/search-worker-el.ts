import { serveSearch } from "./search-serve.ts";
import { nodeSql } from "./sqlite-node.ts";
import { chooseSql } from "./sqlite.ts";

chooseSql(nodeSql);
serveSearch();
