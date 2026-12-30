import { ChannelGone, RelayError } from "@kiwi/core/client/relay-errors.ts";
import type { CachedKept, Reopened, Unread } from "@kiwi/core/cache-row.ts";
import { DOC_LEVEL } from "@kiwi/core/doc/level.ts";
import type { Message } from "@kiwi/core/protocol.ts";

import type {
  CallResult,
  ChannelCallName,
  ChannelCalls,
  ChannelOps,
  ChannelView,
  DocEvent,
  FollowEvent,
  FollowOptions,
  JoinCheck,
  KeysAsk,
  KeysPort,
  KeysPush,
  KeysReply,
  OlderRows,
  WireError,
  RelayHas,
} from "../../../desktop/src/bridge.ts";
import type { IndexHit, Searched } from "../../../desktop/src/search-types.ts";
import { fromWire, toWire } from "../../../desktop/src/wire.ts";
import { heldPipe, type PipeIn } from "@kiwi/core/doc/held-pipe.ts";

export class MayHaveRun extends TypeError {}

export function errorOf(w: WireError): Error {
  switch (w.kind) {
    case "gone":
      return new ChannelGone(w.why);
    case "relay":
      return new RelayError(w.status, w.message, w.tag);
    case "unreachable":
      return w.lost ? new MayHaveRun(w.message) : new TypeError(w.message);
    case "other":
      return Object.assign(new Error(w.message), w.tag ? { _tag: w.tag } : {});
  }
}

interface Sub {
  code: string;
  on: (e: FollowEvent) => void;
  last: number;
  remote: number | null;
  stopped: boolean;
  watch: boolean;
  run: number;
}

const restarting = (r: KeysReply): boolean => !r.ok && r.error.kind === "unreachable" && r.error.lost === "restart";

export function remoteOps(port: KeysPort): ChannelOps {
  const ask = async (a: KeysAsk): Promise<unknown> => {
    const r = await port.request(a);
    if (r.ok) return fromWire(r.value);
    throw errorOf(r.error);
  };
  const subs = new Set<Sub>();
  const byRemote = new Map<number, Sub>();
  const docs = new Map<number, (e: DocEvent) => void>();
  const docDown = new Set<() => void>();
  let starting = 0;
  const early = new Map<number, KeysPush[]>();
  const drop = (s: Sub): void => {
    s.stopped = true;
    subs.delete(s);
    if (s.remote !== null) byRemote.delete(s.remote);
    s.remote = null;
  };
  const heard = (s: Sub, p: KeysPush): void => {
    if (s.stopped) return;
    const ev = fromWire(p.event) as FollowEvent;
    if (ev._tag === "Message") s.last = Math.max(s.last, ev.message.seq);
    if (ev._tag === "Unread") s.last = Math.max(s.last, ev.seq);
    if (ev._tag === "Head") s.last = Math.max(s.last, ev.seq);
    if (ev._tag === "Failed") drop(s);
    s.on(ev);
  };
  const start = (s: Sub) => {
    const run = ++s.run;
    starting++;
    void port.request({ op: "follow", code: s.code, since: s.last, ...(s.watch ? { watch: true } : {}) }).then((r) => {
      starting--;
      const sub = r.ok ? fromWire(r.value) : null;
      const held = typeof sub === "number" ? (early.get(sub) ?? []) : [];
      if (typeof sub === "number") early.delete(sub);
      if (starting === 0) early.clear();
      if (run !== s.run) return;
      if (!r.ok) {
        if (s.stopped || restarting(r)) return;
        subs.delete(s);
        return s.on({ _tag: "Failed", error: r.error });
      }
      if (typeof sub !== "number") return;
      if (s.stopped) {
        void port.request({ op: "unfollow", sub });
        return;
      }
      s.remote = sub;
      byRemote.set(sub, s);
      for (const p of held) heard(s, p);
    });
  };
  port.onPush((p) => {
    const d = docs.get(p.sub);
    if (d) return d(fromWire(p.event) as DocEvent);
    const s = byRemote.get(p.sub);
    if (s) return heard(s, p);
    if (starting > 0) early.set(p.sub, [...(early.get(p.sub) ?? []), p]);
  });
  port.onRestart(() => {
    docs.clear();
    for (const down of [...docDown]) down();
    byRemote.clear();
    early.clear();
    for (const s of subs) {
      s.remote = null;
      s.on({ _tag: "Status", line: "reconnecting to the part of Channels that holds your keys" });
      s.on({ _tag: "Down" });
      start(s);
    }
  });
  return {
    call: <K extends ChannelCallName>(code: string, op: K, ...args: Parameters<ChannelCalls[K]>) => ask({ op: "call", code, name: op, args: toWire(args) }) as Promise<CallResult<K>>,
    create: (name, token, me) => ask({ op: "create", name, token, me }) as Promise<ChannelView>,
    requestJoin: (code, name) => ask({ op: "requestJoin", code, name }) as Promise<ChannelView>,
    joinStatus: (code) => ask({ op: "joinStatus", code }) as Promise<JoinCheck>,
    forget: async (code) => void (await ask({ op: "forget", code })),
    deleteUnmade: async (code) => void (await ask({ op: "deleteUnmade", code })),
    finishCreating: async () => void (await ask({ op: "finishCreating" })),
    relayHas: (code) => ask({ op: "relayHas", code }) as Promise<RelayHas>,
    setAside: (code) => ask({ op: "setAside", code }) as Promise<boolean>,
    bringBack: async (code) => void (await ask({ op: "bringBack", code })),
    presence: async (code, p) => void (await ask({ op: "presence", code, p: toWire(p) })),
    openRows: (code, rows) => ask({ op: "openRows", code, rows: toWire(rows) }) as Promise<(Message | Unread | null)[]>,
    reopenRows: async (code, rows) => {
      const out = (await ask({ op: "openRows", code, rows: toWire(rows), keep: true })) as Reopened | (Message | Unread | null)[];
      return Array.isArray(out) ? { opened: out, rows: [] } : out;
    },
    olderRows: (code, before, limit) => ask({ op: "olderRows", code, before, limit }) as Promise<OlderRows>,
    indexRows: (code, rows, inputs, from) => ask({ op: "indexRows", code, rows: toWire(rows), inputs: toWire(inputs), from }) as Promise<number | null>,
    searchHistory: (code, search) => ask({ op: "searchHistory", code, ask: toWire(search) }) as Promise<Searched | null>,
    historyAround: (code, around) => ask({ op: "historyAround", code, ask: toWire(around) }) as Promise<IndexHit[] | null>,
    keep: (code, state) => ask({ op: "keep", code, state: toWire(state) }) as Promise<CachedKept | null>,
    openKept: (code, sealed) => ask({ op: "openKept", code, sealed: toWire(sealed) }),
    nudge: () => void port.request({ op: "nudge" }),
    doc: (code, thread, th, on): PipeIn => {
      const { pipe, attach } = heldPipe();
      let sub: number | null = null;
      let closed = false;
      const down = (): void => {
        docDown.delete(down);
        if (!closed) on({ _tag: "Down" });
      };
      docDown.add(down);
      void port.request({ op: "doc", code, thread, th, level: DOC_LEVEL }).then((r) => {
        if (!r.ok) {
          if (restarting(r)) return;
          docDown.delete(down);
          if (!closed) on({ _tag: "Failed", error: r.error });
          return;
        }
        const id = fromWire(r.value);
        if (typeof id !== "number") return;
        sub = id;
        docs.set(id, (e) => {
          if (!closed) on(e);
        });
        attach({
          update: (update) => void port.request({ op: "docIn", sub: id, update }),
          aware: (state) => void port.request({ op: "docAware", sub: id, state: toWire(state) }),
          close: () => {
            docs.delete(id);
            void port.request({ op: "undoc", sub: id });
          },
        });
      });
      return {
        ...pipe,
        close: () => {
          closed = true;
          docDown.delete(down);
          pipe.close();
          if (sub !== null) docs.delete(sub);
        },
      };
    },
    follow: (code, since, on, opts?: FollowOptions) => {
      const s: Sub = { code, on, last: since, remote: null, stopped: false, watch: opts?.watch === true, run: 0 };
      subs.add(s);
      start(s);
      return () => {
        s.stopped = true;
        subs.delete(s);
        if (s.remote === null) return;
        byRemote.delete(s.remote);
        void port.request({ op: "unfollow", sub: s.remote });
      };
    },
  };
}
