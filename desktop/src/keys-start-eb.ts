import path from "node:path";

import { attachKeys, dataDir } from "./host-eb.ts";
import { keysController, type KeysFrame } from "./keys-controller.ts";
import { bunWorker } from "./keys-worker-bun.ts";
import { answerKeys } from "./keys-host.ts";
import { logMainLine } from "./main-log.ts";
import { keysView } from "./store.ts";

let toPage: (frame: KeysFrame) => void = () => {};

export const keys = keysController({
  spawn: () => bunWorker(path.join(import.meta.dir, "keys.js")),
  init: () => ({ type: "init", dir: dataDir, ...keysView() }),
  answer: answerKeys,
  trouble: (text) => logMainLine(`keys process: ${text}`),
  toPage: (frame) => toPage(frame),
});

export function keysToPage(send: (frame: KeysFrame) => void): void {
  toPage = send;
}

export function startKeys(): void {
  attachKeys((m) => keys.tell(m));
  keys.start();
}
