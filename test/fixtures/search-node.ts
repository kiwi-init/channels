import type { Message } from "@kiwi/core/protocol.ts";
import type { Roster } from "@kiwi/core/state.ts";

import { SearchHost } from "../../desktop/src/search-host.ts";
import { nodeSearchWorker } from "../../desktop/src/search-worker-node.ts";

const [worker, file] = process.argv.slice(2);
if (!worker || !file) throw new Error("usage: search-node <search.mjs> <index file>");

const ROOM = "f".repeat(32);
const roster: Roster = [{ name: "win", pk: "pk-win", owner: true, at: 0, active: true, kind: "agent" }];
const line = (seq: number): Message => ({ v: 1, id: `m${seq}`, seq, from: "win", pk: "pk-win", sigOk: true, kind: "msg", body: `note ${seq} about the archive`, ts: seq, rts: seq }) as Message;

const host = new SearchHost(
  () => nodeSearchWorker(worker),
  () => {},
  60_000,
  60_000,
);
await host.open("c", { file, key: "a".repeat(43), roomId: ROOM });
await host.feed(
  "c",
  Array.from({ length: 20 }, (_, i) => line(i + 1)),
  { roster, roomsFloor: null, guardFloor: null, now: 0 },
  1,
);
const hits = (await host.search("c", "archive", ["general"], 100, 20)).hits.length;
await host.close();
process.stdout.write(JSON.stringify({ hits }));
