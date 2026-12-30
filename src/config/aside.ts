import { dropSeats, updateConfig, type ChannelConfig, type Config } from "./file.ts";
import { keysFit, keysIn, keysStaying, keyStill, type SeatKey } from "./identities.ts";
import { dropChannel, dropMember, dropRoom, entryOf } from "./wipe.ts";

type OwnerKey = { kind: "named"; name: string } | { kind: "unread" } | { kind: "not-here" };

function ownerKey(c: ChannelConfig, asking: string): OwnerKey {
  const { held, unread } = keysIn(c.roomId);
  const key = c.ownerPk ? held.find((k) => k.pk === c.ownerPk) : undefined;
  const certain = !!c.ownerPk && !unread.length && held.every((k) => k.pk);
  if (key && (certain || key.name === asking)) return { kind: "named", name: key.name };
  return { kind: certain ? "not-here" : "unread" };
}

export type Forgotten =
  | { kind: "forgotten"; privateLeft: boolean }
  | { kind: "agent-forgotten"; name: string }
  | { kind: "others-stay"; keys: string[] }
  | { kind: "owner-stays" }
  | { kind: "unread-stays" };

export function forgetGone(alias: string, name: string, seat: SeatKey, why: "closed" | "removed"): Forgotten {
  let forgot: Forgotten = { kind: "unread-stays" };
  let whole = false;
  updateConfig((cfg) => {
    const c = entryOf(cfg, alias, seat.roomId, "nothing was forgotten");
    const owner = ownerKey(c, name);
    if (seat.pk === c.ownerPk || (owner.kind === "named" && owner.name === name)) {
      forgot = { kind: "owner-stays" };
      return;
    }
    if (owner.kind === "unread") return;
    const closed = owner.kind === "not-here" && why === "closed";
    if (closed && !keysStaying(cfg, seat.roomId).length && keyStill(cfg, name, seat) && keysFit(seat.roomId)) {
      dropChannel(cfg, alias, seat.roomId);
      whole = true;
    } else whole = dropMember(cfg, alias, name, seat);
    if (owner.kind === "named") forgot = { kind: "agent-forgotten", name };
    else forgot = closed && !whole ? { kind: "others-stay", keys: keysStaying(cfg, seat.roomId) } : { kind: "forgotten", privateLeft: false };
  });
  const privateLeft = whole && dropRoom(seat.roomId);
  return privateLeft ? { kind: "forgotten", privateLeft } : forgot;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const readable = (v: unknown): v is ChannelConfig => isRecord(v) && [v.roomId, v.relay, v.ownerPk].every((x) => typeof x === "string");

function asideIn(cfg: Config): Record<string, unknown> {
  if (cfg.aside === undefined || cfg.aside === null) return {};
  if (!isRecord(cfg.aside)) throw new Error("the channels set aside in config.json can't be read, so nothing was changed");
  return cfg.aside;
}

function freeName(name: string, own: object, other: object): string {
  if (!Object.hasOwn(own, name)) return name;
  let n = 2;
  while (Object.hasOwn(own, `${name}-${n}`) || Object.hasOwn(other, `${name}-${n}`)) n++;
  return `${name}-${n}`;
}

export const channelsAside = (cfg: Config): [string, ChannelConfig][] => (isRecord(cfg.aside) ? Object.entries(cfg.aside).filter((e): e is [string, ChannelConfig] => readable(e[1])) : []);

export const isAside = (cfg: Config, alias: string): boolean => isRecord(cfg.aside) && Object.hasOwn(cfg.aside, alias);

export function setAside(alias: string, owner: SeatKey): string {
  let name = alias;
  updateConfig((cfg) => {
    const c = entryOf(cfg, alias, owner.roomId, "nothing was changed");
    if (c.ownerPk !== owner.pk) throw new Error(`"${alias}" has another owner now, so nothing was changed`);
    const aside = asideIn(cfg);
    name = freeName(alias, aside, cfg.channels);
    cfg.aside = { ...aside, [name]: c };
    delete cfg.channels[alias];
    if (cfg.default === alias) delete cfg.default;
    dropSeats(cfg, (b) => b.alias === alias);
  });
  return name;
}

export function restoreAside(name: string): string {
  let alias = name;
  updateConfig((cfg) => {
    const { [name]: entry, ...rest } = asideIn(cfg);
    if (entry === undefined) throw new Error(`no channel "${name}" is set aside on this computer (see: kiwi channels)`);
    if (!readable(entry)) throw new Error(`what is kept of "${name}" in config.json can't be read, so nothing was changed`);
    const held = Object.entries(cfg.channels).find(([, c]) => c.roomId === entry.roomId);
    if (held) throw new Error(`this computer is already in that channel as "${held[0]}", so nothing was changed`);
    alias = freeName(name, cfg.channels, rest);
    cfg.channels[alias] = entry;
    if (Object.keys(rest).length) cfg.aside = rest;
    else delete cfg.aside;
  });
  return alias;
}
