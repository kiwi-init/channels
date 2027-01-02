import { GENERAL_ROOM, type Message } from "../protocol.ts";
import { sentTo } from "../room-rules.ts";
import { filedIn, surelyIn } from "./places.ts";
import type { ChannelState } from "./types.ts";

export const elsewhere = (what: string): string => `${what} is in a direct conversation you aren't part of, so it isn't shown here`;
const unplaced = (what: string): string => `Kiwi no longer knows which conversation ${what} belongs to. It may be a direct one you aren't part of, so it isn't shown here`;

export function leftOut(lines: number): string {
  if (!lines) return "";
  const [are, belong] = lines === 1 ? ["1 line is", "it belongs"] : [`${lines} lines are`, "they belong"];
  return `${are} left out: Kiwi no longer knows which conversation ${belong} to. It may be a direct one you aren't part of.`;
}

const answering = (key: string): number | undefined => {
  const digits = /^answering #(\d+)$/.exec(key)?.[1];
  return digits === undefined ? undefined : Number(digits);
};

export interface Outside {
  hidesRoom: (id: string) => boolean;
  hides: (m: Message) => boolean;
  surelyHides: (m: Message) => boolean;
  unsure: (m: Message) => boolean;
  whyHidden: (m: Message) => string | null;
  hidesFact: (key: string) => boolean;
}

export function outsideOf(state: ChannelState, saved: unknown, me: string): Outside {
  const shut = new Map([...state.rooms].filter(([, room]) => room.dm && !sentTo(room, me, state.members)).map(([id, room]) => [id, room.at]));
  const since = Math.min(...shut.values());
  const { roomOf, holds, isLost } = filedIn(state, saved);
  const at = (seq: number): string | undefined => roomOf.get(seq) ?? ((holds(seq) || state.tasks.has(seq)) && !isLost(seq) ? GENERAL_ROOM : undefined);

  const roomIn = (m: Message): string | undefined => {
    const ev = m.ev;
    switch (ev?.op) {
      case "react":
      case "msg.edit":
      case "msg.delete":
        return at(ev.seq);
      case "ask.name":
      case "ask.close":
        return at(ev.ask);
      case "room.create":
      case "room.members":
      case "room.rename":
      case "room.leave":
      case "room.seal":
        return ev.id;
      case "room.msg":
        return ev.room;
      case "fact.set":
      case "fact.del": {
        const seq = answering(ev.key);
        return seq === undefined ? GENERAL_ROOM : at(seq);
      }
      default:
        return surelyIn(state, saved, m);
    }
  };
  const sees = (m: Message): "shown" | "hidden" | "unsure" => {
    if (!shut.size) return "shown";
    const room = roomIn(m);
    if (room !== undefined && shut.has(room)) return "hidden";
    if (room !== undefined && (room === GENERAL_ROOM || state.rooms.has(room))) return "shown";
    return (m.rts ?? m.ts) < since ? "shown" : "unsure";
  };
  return {
    hidesRoom: (id) => shut.has(id),
    hides: (m) => sees(m) !== "shown",
    surelyHides: (m) => sees(m) === "hidden",
    unsure: (m) => sees(m) === "unsure",
    whyHidden: (m) => {
      const what = `#${m.seq}`;
      const seen = sees(m);
      return seen === "shown" ? null : seen === "hidden" ? elsewhere(what) : unplaced(what);
    },
    hidesFact: (key) => {
      const seq = answering(key);
      return seq !== undefined && shut.has(at(seq) ?? "");
    },
  };
}
