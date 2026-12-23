// One WebSocket that carries many room sockets (`/v1/mux`), so a machine hosting many
// agents keeps one connection per relay instead of one per seat.
//
// Each room on it is exactly the room socket a client would open on its own: the same
// path, query and signed token, checked by the same code, because the relay opens that
// socket itself and pipes it. Clients that don't use /v1/mux see no change.
//
// Client -> relay (JSON text frames):
//   {"t":"open","ch":1,"room":"<32 hex>","query":"since=0&echo=0","auth":"<signed token>"}
//   {"t":"send","ch":1,"f":"<the frame, as the room socket takes it>"}
//   {"t":"close","ch":1}
//   {"t":"ping"}                                   -> {"t":"pong"}
// Relay -> client:
//   {"t":"opened","ch":1}
//   {"ch":1,"f":"<the room's frame, verbatim>"}
//   {"t":"closed","ch":1,"code":4403,"reason":"..."}   the room socket's own close code; a
//     refused upgrade closes with 4000 + its HTTP status (4403 removed, 4410 closed, 4401...),
//     a room that didn't open in time with 4504
//   {"t":"err","error":"..."}                     a frame the relay couldn't read

import { PING, PONG } from "@kiwi/core/protocol.ts";

export const MUX_PATH = "/v1/mux";
const MUX_MAX_ROOMS = 256;
const ROOM_OPENS_WITHIN = 60_000;
const ROOM_RE = /^[0-9a-f]{32}$/;
const QUERY_RE = /^[A-Za-z0-9=&._%-]{0,512}$/;

/** One room socket the relay opened for a mux. */
export interface RoomLink {
  send(frame: string): void;
  close(code?: number, reason?: string): void;
}

interface RoomEvents {
  frame(f: string): void;
  closed(code: number, reason: string): void;
}

/** Open a room socket as if the client had: `room`, its query and its signed token. */
export type DialRoom = (room: string, query: string, auth: string, on: RoomEvents, signal: AbortSignal) => Promise<RoomLink>;

interface Opening {
  cancel(): void;
}

export interface MuxSession {
  message(raw: string): void;
  close(): void;
  rooms(): number;
}

/** A refused upgrade's close code: 4000 + its status, as the room socket's own codes read. */
export const refusedCode = (status: number): number => (status >= 400 && status < 600 ? 4000 + status : 4500);

export function muxSession(send: (frame: string) => void, dial: DialRoom, opensWithin = ROOM_OPENS_WITHIN): MuxSession {
  const links = new Map<number, RoomLink | Opening>();
  let ended = false;
  const say = (v: object) => {
    if (!ended) send(JSON.stringify(v));
  };
  const end = (link: RoomLink | Opening, reason: string) => ("cancel" in link ? link.cancel() : link.close(1000, reason));
  const open = (ch: number, room: string, query: string, auth: string) => {
    let gone = false;
    const dialing = new AbortController();
    const opening: Opening = {
      cancel: () => {
        gone = true;
        clearTimeout(late);
        dialing.abort();
      },
    };
    const late = setTimeout(() => {
      opening.cancel();
      links.delete(ch);
      say({ t: "closed", ch, code: 4504, reason: `the room didn't open in ${opensWithin / 1000} s` });
    }, opensWithin);
    links.set(ch, opening);
    const on: RoomEvents = {
      frame: (f) => {
        if (!gone && links.has(ch)) say({ ch, f });
      },
      closed: (code, reason) => {
        if (gone) return;
        gone = true;
        clearTimeout(late);
        links.delete(ch);
        say({ t: "closed", ch, code, reason });
      },
    };
    dial(room, query, auth, on, dialing.signal).then(
      (link) => {
        if (gone) return void link.close(1000, "closed by the mux");
        clearTimeout(late);
        links.set(ch, link);
        say({ t: "opened", ch });
      },
      (err: unknown) => {
        const code = (err as { code?: unknown } | null)?.code;
        on.closed(typeof code === "number" ? code : 4500, err instanceof Error ? err.message : "the room didn't open");
      },
    );
  };
  return {
    rooms: () => links.size,
    message(raw) {
      if (raw === PING) return void send(PONG);
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return say({ t: "err", error: "not JSON" });
      }
      const ch = m.ch;
      if (typeof ch !== "number" || !Number.isInteger(ch) || ch < 1) return say({ t: "err", error: "each frame needs a channel number ch" });
      if (m.t === "open") {
        const { room, query = "", auth } = m;
        if (typeof room !== "string" || !ROOM_RE.test(room) || typeof query !== "string" || !QUERY_RE.test(query) || typeof auth !== "string" || !auth)
          return say({ t: "closed", ch, code: 4400, reason: "open needs room, query and auth" });
        if (links.has(ch)) return say({ t: "closed", ch, code: 4400, reason: "that channel number is in use" });
        if (links.size >= MUX_MAX_ROOMS) return say({ t: "closed", ch, code: 4429, reason: `at most ${MUX_MAX_ROOMS} rooms on one connection` });
        return open(ch, room, query, auth);
      }
      const link = links.get(ch);
      if (m.t === "send") {
        if (typeof m.f !== "string") return say({ t: "err", error: "send needs f, the frame as text" });
        if (link && "send" in link) link.send(m.f);
        return;
      }
      if (m.t === "close") {
        links.delete(ch);
        if (link) end(link, "closed by the client");
        return say({ t: "closed", ch, code: 1000, reason: "closed by the client" });
      }
      say({ t: "err", error: "unknown frame" });
    },
    close() {
      ended = true;
      for (const link of links.values()) end(link, "the mux closed");
      links.clear();
    },
  };
}
