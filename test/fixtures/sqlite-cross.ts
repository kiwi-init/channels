import fs from "node:fs";

import { SearchIndex } from "../../desktop/src/search-index.ts";
import { nodeSql } from "../../desktop/src/sqlite-node.ts";
import { chooseSql } from "../../desktop/src/sqlite.ts";

chooseSql(nodeSql);
const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error("usage: sqlite-cross <bun index> <node index>");
const index = SearchIndex.from(new Uint8Array(fs.readFileSync(from)));
if (!index) throw new Error("the index Bun wrote didn't open under Node");
const found = index.search("archive", ["room-a"], 10).map((h) => h.seq);
index.put([{ seq: 9, text: "written under node about the archive", from: "node", room: "room-a", at: 9 }]);
fs.writeFileSync(to, index.bytes());
process.stdout.write(JSON.stringify({ found, count: index.count() }));
