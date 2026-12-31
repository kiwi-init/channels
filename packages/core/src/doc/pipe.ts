import { applyAwarenessUpdate, encodeAwarenessUpdate, type Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { b64url, fromB64url } from "../crypto.ts";
import type { PipeIn, PipeOut } from "./held-pipe.ts";
import { writerFloor } from "./level.ts";

interface Changed {
  added: number[];
  updated: number[];
  removed: number[];
}

export interface WriterGate {
  level: number;
  refused: () => void;
}

export interface Arrival {
  whole: Promise<void>;
  unreadable: Promise<void>;
  patienceMs: number;
}

export function pipeDoc(doc: Y.Doc, awareness: Awareness, on: (out: PipeOut) => void, synced: Promise<void> = Promise.resolve(), gate?: WriterGate, arrival?: Arrival): PipeIn {
  const tag = Symbol("pipe");
  let closed = false;
  let ready = false;
  const others = (ids: readonly number[]): number[] => ids.filter((id) => id !== awareness.clientID);
  const onUpdate = (u: Uint8Array, origin: unknown): void => {
    if (ready && origin !== tag) on({ _tag: "Update", u: b64url(u) });
  };
  const onAware = ({ added, updated, removed }: Changed, origin: unknown): void => {
    const ids = others([...added, ...updated, ...removed]);
    if (ready && origin !== tag && ids.length) on({ _tag: "Aware", u: b64url(encodeAwarenessUpdate(awareness, ids)) });
  };
  doc.on("update", onUpdate);
  awareness.on("update", onAware);
  let whole = false;
  let unreadable = false;
  void (arrival?.whole ?? synced).then(() => {
    whole = true;
    if (ready && !closed) on({ _tag: "Synced" });
  });
  void arrival?.unreadable.then(() => {
    unreadable = true;
    if (ready && !closed && !whole) on({ _tag: "Unreadable" });
  });
  const opened = arrival ? Promise.race([synced, new Promise<void>((done) => setTimeout(done, arrival.patienceMs))]) : synced;
  void opened.then(() => {
    if (closed) return;
    ready = true;
    on({ _tag: "Update", u: b64url(Y.encodeStateAsUpdate(doc)) });
    const ids = others([...awareness.getStates().keys()]);
    if (ids.length) on({ _tag: "Aware", u: b64url(encodeAwarenessUpdate(awareness, ids)) });
    on(whole ? { _tag: "Ready" } : { _tag: "Ready", waiting: true });
    if (unreadable && !whole) on({ _tag: "Unreadable" });
  });
  const close = (): void => {
    if (closed) return;
    closed = true;
    doc.off("update", onUpdate);
    awareness.off("update", onAware);
    awareness.setLocalState(null);
  };
  return {
    update: (u) => {
      if (closed) return;
      if (gate && writerFloor(doc) > gate.level) {
        close();
        return gate.refused();
      }
      Y.applyUpdate(doc, fromB64url(u), tag);
    },
    aware: (state) => {
      if (!closed) awareness.setLocalState(state);
    },
    close,
  };
}

export function mirrorAware(awareness: Awareness, u: string, origin: unknown): void {
  applyAwarenessUpdate(awareness, fromB64url(u), origin);
}
