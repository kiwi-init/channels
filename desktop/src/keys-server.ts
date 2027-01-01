import type { PresenceFields } from "@kiwi/core/client.ts";
import type { ChannelAccess } from "@kiwi/core/crypto.ts";
import type { JoinClaims } from "@kiwi/core/membership.ts";
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts";
import type { ChannelIdentityView, HistoryAround, HistorySearch, KeysPush, KeysReply } from "./bridge.ts";
import type { FoldInputs } from "./search-types.ts";
import type { Settled } from "./seats.ts";
import { isCall, wireError, type Keyring } from "./keyring.ts";
import { fromWire, toWire } from "./wire.ts";

const text = (v: unknown): string => {
  if (typeof v !== "string") throw new Error("bad request");
  return v;
};

const count = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Error("bad request");
  return v;
};

function meOf(v: unknown): { name: string } | null {
  if (v === null || v === undefined) return null;
  return { name: text((v as { name?: unknown }).name) };
}

export interface KeysSession {
  handle(raw: unknown): Promise<KeysReply | null>;
  close(): void;
}

export function serveKeys(k: Keyring, push: (p: KeysPush) => void): KeysSession {
  const subs = new Map<number, () => void>();
  const docs = new Map<number, PipeIn>();
  const run = async (r: Record<string, unknown>, id: number): Promise<unknown> => {
    switch (r.op) {
      case "call": {
        if (!isCall(r.name)) throw new Error("no such call");
        const args = fromWire(r.args);
        if (!Array.isArray(args)) throw new Error("bad request");
        return k.callRaw(text(r.code), r.name, args);
      }
      case "create":
        return k.create(text(r.name), r.token === null ? null : text(r.token), meOf(r.me));
      case "requestJoin":
        return k.requestJoin(text(r.code), text(r.name));
      case "joinStatus":
        return k.joinStatus(text(r.code));
      case "forget":
        return k.forget(text(r.code));
      case "deleteUnmade":
        return k.deleteUnmade(text(r.code));
      case "finishCreating":
        return k.finishCreating();
      case "relayHas":
        return k.relayHas(text(r.code));
      case "setAside":
        return k.setAside(text(r.code));
      case "bringBack":
        return k.bringBack(text(r.code));
      case "presence": {
        const p = fromWire(r.p);
        if (!p || typeof p !== "object" || Array.isArray(p)) throw new Error("bad request");
        return k.presence(text(r.code), p as PresenceFields);
      }
      case "openRows": {
        const rows = fromWire(r.rows);
        return r.keep === true ? k.reopenRows(text(r.code), Array.isArray(rows) ? rows : []) : k.openRows(text(r.code), Array.isArray(rows) ? rows : []);
      }
      case "indexRows": {
        const rows = fromWire(r.rows);
        const inputs = fromWire(r.inputs);
        const from = Number(r.from);
        if (!inputs || typeof inputs !== "object" || Array.isArray(inputs) || !Number.isSafeInteger(from) || from < 1) throw new Error("bad request");
        return k.indexRows(text(r.code), Array.isArray(rows) ? rows : [], inputs as FoldInputs, from);
      }
      case "searchHistory": {
        const ask = fromWire(r.ask) as Partial<HistorySearch> | null;
        if (!ask || typeof ask.query !== "string" || !Array.isArray(ask.rooms) || !ask.rooms.every((x) => typeof x === "string")) throw new Error("bad request");
        return k.searchHistory(text(r.code), { query: ask.query, rooms: ask.rooms, limit: Number(ask.limit) || 50, head: Number(ask.head) || 0 });
      }
      case "historyAround": {
        const ask = fromWire(r.ask) as Partial<HistoryAround> | null;
        if (!ask || !Number.isSafeInteger(ask.seq) || !Array.isArray(ask.rooms) || !ask.rooms.every((x) => typeof x === "string")) throw new Error("bad request");
        return k.historyAround(text(r.code), { seq: ask.seq!, rooms: ask.rooms, span: Number(ask.span) || 40 });
      }
      case "olderRows":
        return k.olderRows(text(r.code), Number(r.before), Number(r.limit));
      case "keep": {
        const state = fromWire(r.state);
        if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("bad request");
        return k.keep(text(r.code), state);
      }
      case "openKept":
        return k.openKept(text(r.code), fromWire(r.sealed));
      case "follow": {
        const stop = k.follow(text(r.code), count(r.since), (event) => push({ sub: id, event: toWire(event) }), { watch: r.watch === true });
        subs.set(id, stop);
        return id;
      }
      case "doc": {
        const held: KeysPush[] = [];
        let live = false;
        const pipe = k.doc(
          text(r.code),
          text(r.thread),
          r.th === null ? null : text(r.th),
          (event) => {
            const p = { sub: id, event: toWire(event) };
            if (live) push(p);
            else held.push(p);
          },
          r.level === undefined ? 0 : count(r.level),
        );
        docs.set(id, pipe);
        setTimeout(() => {
          live = true;
          for (const p of held.splice(0)) push(p);
        }, 0);
        return id;
      }
      case "docIn":
        docs.get(count(r.sub))?.update(text(r.update));
        return null;
      case "docAware": {
        const state = fromWire(r.state);
        docs.get(count(r.sub))?.aware(state && typeof state === "object" && !Array.isArray(state) ? (state as Record<string, unknown>) : null);
        return null;
      }
      case "undoc": {
        const sub = count(r.sub);
        docs.get(sub)?.close();
        docs.delete(sub);
        return null;
      }
      case "nudge":
        k.nudge();
        return null;
      case "unfollow": {
        const sub = count(r.sub);
        subs.get(sub)?.();
        subs.delete(sub);
        return null;
      }
      default:
        throw new Error("bad request");
    }
  };
  return {
    handle: async (raw) => {
      if (!raw || typeof raw !== "object") return null;
      const r = raw as Record<string, unknown>;
      if (typeof r.id !== "number") return null;
      const id = r.id;
      try {
        return { id, ok: true, value: toWire(await run(r, id)) };
      } catch (e) {
        return { id, ok: false, error: wireError(e) };
      }
    },
    close: () => {
      for (const stop of subs.values()) stop();
      subs.clear();
      for (const pipe of docs.values()) pipe.close();
      docs.clear();
    },
  };
}

export interface KeysView {
  relay: string;
  seats: ChannelIdentityView[];
  person: string | null;
  mine: string[];
  signedOut: boolean;
}

export type HostToKeys =
  | ({ type: "init"; dir: string; indexes: string[] } & KeysView)
  | ({ type: "seats" } & KeysView)
  | { type: "flush" }
  | { type: "relay"; relay: string }
  | { type: "nudge" }
  | { type: "ping" }
  | { type: "port" }
  | { type: "done"; id: number; error?: string; claim?: JoinClaims | null; token?: string | null; settled?: boolean };

export type KeysToHost =
  | { type: "save"; id: number; entry: ChannelIdentityView; approvedRequest: string | undefined }
  | { type: "access"; id: number; code: string; pk: string; access: ChannelAccess }
  | { type: "forget"; id: number; code: string }
  | { type: "settle"; id: number; code: string; how: Settled }
  | { type: "aside"; id: number; code: string }
  | { type: "back"; id: number; code: string }
  | { type: "closing"; id: number; code: string; on: boolean }
  | { type: "prove"; id: number; code: string; memberPk: string }
  | { type: "githubToken"; id: number }
  | { type: "flushed"; id: 0 }
  | { type: "trouble"; id: 0; text: string }
  | { type: "pong"; id: 0 };
