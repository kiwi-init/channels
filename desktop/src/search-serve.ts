import { parentPort } from "node:worker_threads";

import { oneByOne, SearchCore } from "./search-core.ts";

export function serveSearch(): void {
  const port = parentPort;
  if (!port) throw new Error("the search worker runs only inside a Worker");
  port.on(
    "message",
    oneByOne(new SearchCore(), (reply) => port.postMessage(reply)),
  );
}
