import { dropSeats, loadConfig, updateConfig, type ChannelConfig, type Config } from "./file.ts";
import { keysIn, savedIdentityKey } from "./identities.ts";
import { forgetMember, wipeChannel } from "./wipe.ts";

type OwnerKey = { kind: "named"; name: string } | { kind: "unread" } | { kind: "not-here" };

function ownerKey(alias: string): OwnerKey {
  const c = loadConfig().channels[alias];
  if (!c) return { kind: "not-here" };
  const { names, unread } = keysIn(c.roomId);
  const name = names.find((n) => savedIdentityKey(n, c.roomId) === c.ownerPk);
  if (name !== undefined) return { kind: "named", name };
  return unread.length ? { kind: "unread" } : { kind: "not-here" };
}

export type Forgotten = { kind: "forgotten"; privateLeft: boolean } | { kind: "agent-forgotten"; name: string } | { kind: "owner-stays" } | { kind: "unread-stays" };

export function forgetGone(alias: string, name: string | undefined, why: "closed" | "removed"): Forgotten {
  const owner = ownerKey(alias);
  if (owner.kind === "unread") return { kind: "unread-stays" };
  if (owner.kind === "named") {
    if (name === undefined || name === owner.name) return { kind: "owner-stays" };
    forgetMember(alias, name);
    return { kind: "agent-forgotten", name };
  }
  if (why === "closed") return { kind: "forgotten", privateLeft: wipeChannel(alias) };
  return { kind: "forgotten", privateLeft: name !== undefined && forgetMember(alias, name) };
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const readable = (v: unknown): v is ChannelConfig => isRecord(v) && [v.roomId, v.relay, v.ownerPk].every((x) => typeof x === "string");

function asideIn(cfg: Config): Record<string, unknown> {
  if (cfg.aside === undefined || cfg.aside === null) return {};
  if (!isRecord(cfg.aside)) throw new Error("the channels set aside in config.json can't be read, so nothing was changed");
  return cfg.aside;
}

function freeName(name: string, taken: object): string {
  if (!Object.hasOwn(taken, name)) return name;
  let n = 2;
  while (Object.hasOwn(taken, `${name}-${n}`)) n++;
  return `${name}-${n}`;
}

export const channelsAside = (cfg: Config): [string, ChannelConfig][] => (isRecord(cfg.aside) ? Object.entries(cfg.aside).filter((e): e is [string, ChannelConfig] => readable(e[1])) : []);

export function setAside(alias: string): string {
  let name = alias;
  updateConfig((cfg) => {
    const aside = asideIn(cfg);
    const c = cfg.channels[alias];
    if (!c) throw new Error(`unknown channel "${alias}"`);
    name = freeName(alias, aside);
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
    alias = freeName(name, cfg.channels);
    cfg.channels[alias] = entry;
    if (Object.keys(rest).length) cfg.aside = rest;
    else delete cfg.aside;
  });
  return alias;
}
