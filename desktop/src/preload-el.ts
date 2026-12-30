import { contextBridge, ipcRenderer, webUtils } from "electron";

import type { KeysReply, KeysRequest } from "./bridge.ts";
import { makeBridge, type Call, type CallArgs, type CallValue, type Push, type Pushes } from "./calls.ts";
import { answered, BOOT, bootOf, CALL, CARRIED, DROPPED, KEYS, KEYS_PUSH, LANGUAGE, PUSH } from "./el-bridge.ts";
import type { KeysFrame } from "./keys-controller.ts";
import { keysPort } from "./keys-page.ts";
import { imagesIn } from "./old-page-images.ts";
import { settingsIn } from "./old-page-in.ts";

const boot = bootOf(ipcRenderer.sendSync(BOOT));

const pushes = new Map<Push, Set<(value: never) => void>>();
const frames = new Set<(frame: KeysFrame) => void>();

ipcRenderer.on(PUSH, (_e, name: Push, value: unknown) => {
  for (const cb of pushes.get(name) ?? []) cb(value as never);
});
ipcRenderer.on(KEYS_PUSH, (_e, frame: KeysFrame) => {
  for (const cb of frames) cb(frame);
});

async function call<K extends Call>(name: K, ...args: CallArgs<K>): Promise<CallValue<K>> {
  return answered<CallValue<K>>(await ipcRenderer.invoke(CALL, name, args));
}

function listen<P extends Push>(name: P, cb: (value: Pushes[P]) => void): () => void {
  const set = pushes.get(name) ?? new Set();
  pushes.set(name, set);
  set.add(cb);
  return () => void set.delete(cb);
}

const MAX_DROPPED = 20;

window.addEventListener(
  "drop",
  (e) => {
    const files = [...(e.dataTransfer?.files ?? [])].slice(0, MAX_DROPPED);
    ipcRenderer.send(DROPPED, files.map((f) => webUtils.getPathForFile(f)).filter(Boolean));
  },
  true,
);

function tellLanguage(): void {
  const root = document.documentElement;
  const tell = (): void => ipcRenderer.send(LANGUAGE, root.lang);
  tell();
  new MutationObserver(tell).observe(root, { attributes: true, attributeFilter: ["lang"] });
}

if (boot && window.self === window.top) {
  window.addEventListener("DOMContentLoaded", tellLanguage, { once: true });
  if (boot.carried) {
    ipcRenderer.send(CARRIED, { settings: settingsIn(localStorage, boot.carried.settings) });
    void imagesIn(indexedDB, boot.carried.images).then((images) => ipcRenderer.send(CARRIED, { images }));
  }
  const channels = keysPort({
    session: boot.session,
    keys: async (req: KeysRequest) => answered<KeysReply>(await ipcRenderer.invoke(KEYS, req)),
    onKeys: (cb) => {
      frames.add(cb);
      return () => void frames.delete(cb);
    },
  });
  contextBridge.exposeInMainWorld("kiwi", makeBridge({ snapshot: boot.snapshot, channels, call, listen }));
}
