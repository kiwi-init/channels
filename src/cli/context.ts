import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { OfflineReads } from "@kiwi/core/client.ts";
import { openSession, type Agent } from "../agent.ts";
import { DEFAULT_RELAY, Keystore, type ChannelConfig, type SeatKey } from "../config.ts";
import { claimTook, here, hereAs, notePlainPlace, ownsSeat, seatsNear, type Here } from "../seats.ts";
import { truePlace } from "../tmux-pane.ts";
import { ensureDaemon, reportRead } from "../daemon.ts";
import { seatsFor } from "../hooks.ts";
import { heardFrom } from "../hooks/delivered.ts";
import { tookText } from "../hooks/taken.ts";
import { heldAway, heldText, seatHeldAway } from "../hold.ts";
import { BadName } from "@kiwi/core/refusals.ts";
import { NAME_RE } from "@kiwi/core/membership.ts";
import { args, opt } from "./args.ts";

export class Quit extends Data.TaggedError("Quit")<{ readonly message: string; readonly code: number }> {}

export const die = (message: string, code = 1) => Effect.fail(new Quit({ message, code }));

export function out(line: string): void {
  process.stdout.write(line + "\n");
}

export function err(line: string): void {
  process.stderr.write(line + "\n");
}

export { NAME_RE };

export function relayUrl(): string {
  return (opt.relay ?? process.env.KIWI_RELAY ?? DEFAULT_RELAY).replace(/\/+$/, "");
}

export const acting: { alias?: string; name?: string; seat?: SeatKey } = {};

function reportSeatTook(): void {
  const text = tookText(claimTook(here().session));
  if (text) process.stderr.write(text + "\n");
}

export const config = Effect.gen(function* () {
  return yield* (yield* Keystore).config;
});

const ANSWERING = new Set(["reply", "react", "show"]);

function notYours(seats: readonly { as: string; alias: string }[]): string {
  return `${seats.map((b) => `${b.as} in ${b.alias}`).join(", ")} ${seats.length > 1 ? "work" : "works"} from this folder, and this session is none of them: pass --as NAME to act as one`;
}

function heardSeq(): number | undefined {
  const raw = ANSWERING.has(args[0] ?? "") ? args[1] : opt.re;
  const seq = Number(raw?.replace(/^#/, ""));
  return Number.isInteger(seq) && seq >= 1 ? seq : undefined;
}

function answered(): { alias: string; as: string } | undefined {
  const seq = heardSeq();
  const from = seq === undefined ? [] : heardFrom(here().session, seq);
  return from.length === 1 ? from[0] : undefined;
}

export type Use = "acts" | "reads";

export const channelAlias = Effect.fn("kiwi.channelAlias")(function* (code?: string, use: Use = "acts") {
  const cfg = yield* config;
  const all = Object.keys(cfg.channels);
  const linked = code === undefined ? null : all.filter((a) => cfg.channels[a]?.code === code);
  if (linked && !linked.length) return yield* die("that link is to a channel this machine hasn't joined");
  const explicit = opt.channel ?? process.env.KIWI_CHANNEL ?? (linked?.length === 1 ? linked[0] : undefined);
  const elsewhere = (alias: string) => !!linked && !linked.includes(alias);
  const away = (alias: string) => die(`that link is to a message in ${linked?.join(" or ")}, not in ${alias}: pass -c ${linked?.[0]}`);
  const named = opt.as ?? process.env.KIWI_AS;
  const found = explicit ? [] : seatsFor(process.cwd(), use === "reads" ? { claim: "own" } : {});
  const ours = named ? found : found.filter((b) => ownsSeat(b, declaredHere()));
  if (!explicit) reportSeatTook();
  const fits = ours.length > 1 && named ? ours.filter((b) => b.as === named) : ours;
  const [seat, ...others] = fits;
  const heard = explicit ? undefined : answered();
  const told = heard && cfg.channels[heard.alias] ? heard.alias : undefined;
  const seq = explicit ? undefined : heardSeq();
  const heardIn = seq === undefined ? [] : [...new Set(heardFrom(here().session, seq).map((h) => h.alias))];
  if (heardIn.length > 1) return yield* die(`this session saw #${seq} in more than one channel (${heardIn.join(", ")}): pass -c ALIAS to say which`);
  if (!ours.length && found.length && !told) return yield* die(notYours(found));
  if (others.length || (ours.length > 1 && !seat)) {
    if (told) return elsewhere(told) ? yield* away(told) : (acting.alias = told);
    return yield* die(`this session is several agents here (${ours.map((b) => `${b.as} in ${b.alias}`).join(", ")}); pass -c ALIAS --as NAME to say which`);
  }
  const alias = explicit ?? (told && told !== seat?.alias ? told : seat?.alias) ?? (all.length === 1 ? all[0] : undefined) ?? told;
  if (!alias) {
    if (!all.length) return yield* die("no channel: join one first (kiwi join <code>)");
    const near = seatsNear(process.cwd());
    const channels = [...new Set(near.map((b) => b.alias))];
    if (channels.length > 1)
      return yield* die(
        `this folder has seats in ${channels.slice(0, -1).join(", ")} and ${channels.at(-1)} (${near.map((b) => `${b.as} in ${b.alias}`).join(", ")}): pass -c ALIAS --as NAME to say which`,
      );
    return yield* die(`this directory isn't bound to a channel, and this machine is in several (${all.join(", ")}); pass -c ALIAS --as NAME, or run kiwi from the directory you joined in`);
  }
  if (!cfg.channels[alias]) return yield* die(`unknown channel "${alias}" (see: kiwi channels)`);
  if (elsewhere(alias)) return yield* away(alias);
  acting.alias = alias;
  return alias;
});

export const agentName = Effect.fn("kiwi.agentName")(function* (ch?: ChannelConfig, use: Use = "acts") {
  const keys = yield* Keystore;
  const explicit = opt.as ?? process.env.KIWI_AS;
  let raw = explicit;
  if (!raw && ch) {
    const who = declaredHere();
    const ours = seatsFor(process.cwd(), { room: ch.roomId, ...(use === "reads" ? { claim: "own" as const } : {}) });
    reportSeatTook();
    const cfg = yield* keys.config;
    const inRoom = ours.filter((b) => cfg.channels[b.alias]?.roomId === ch.roomId);
    const owned = inRoom.filter((b) => ownsSeat(b, who));
    const [bound, ...also] = owned;
    const heard = answered();
    const heardAs = heard && cfg.channels[heard.alias]?.roomId === ch.roomId ? heard.as : undefined;
    const lost = !!who.session && heardAs !== undefined && !owned.some((b) => b.as === heardAs);
    if (lost) return yield* die(`this session was shown that message as ${heardAs}, and it isn't ${heardAs} now: pass --as NAME to act as one`);
    const told = heardAs;
    const several = bound !== undefined && also.length > 0;
    if (several && !told) return yield* die(`this session is several agents in this channel (${[bound, ...also].map((b) => b.as).join(", ")}); pass --as NAME to say which`);
    const held = ours.length ? [] : seatsNear(process.cwd()).filter((b) => cfg.channels[b.alias]?.roomId === ch.roomId);
    if (several) raw = told;
    else if (bound) raw = bound.as;
    else if (held.length && here().session) {
      if (held.every((b) => heldAway(b))) return yield* die(held.map((b) => heldText(b.alias, b.as)).join("\n"));
      return yield* die(
        `${held.map((b) => b.as).join(", ")} ${held.length > 1 ? "work" : "works"} from this folder in another session; to take part yourself, run kiwi join with the channel's code (or pass --as NAME)`,
      );
    } else {
      const mine = (yield* keys.identitiesIn(ch.roomId)).filter((n) => n !== ch.owner && n !== ch.person);
      const away = inRoom.filter((b) => !ownsSeat(b, who));
      if (who.session && (away.length || mine.length)) {
        return yield* die(away.length ? notYours(away) : `this session is none of the agents on this machine in this channel (${mine.join(", ")}): pass --as NAME to act as one`);
      } else {
        if (mine.length > 1 && !told) return yield* die(`several agents on this machine are in this channel (${mine.join(", ")}); pass --as NAME`);
        raw = mine.length > 1 ? told : (mine[0] ?? ch.as);
      }
    }
  }
  raw ??= process.env.USER ?? process.env.USERNAME ?? "human";
  const name = raw.trim() || "human";
  if (!NAME_RE.test(name)) return yield* new BadName(`agent name "${name}" is invalid (1-32 letters, digits, _ . or -); pass --as NAME`);
  return name;
});

export const session = Effect.fn("kiwi.session")(function* (code?: string, use: Use = "acts") {
  const alias = yield* channelAlias(code, use);
  const all = yield* config;
  const cfg = all.channels[alias]!;
  acting.name = yield* agentName(cfg, use);
  if (seatHeldAway(all, alias, acting.name)) return yield* die(heldText(alias, acting.name));
  const keys = yield* Keystore;
  if (!(yield* keys.identitiesIn(cfg.roomId)).includes(acting.name)) {
    return yield* die(`${acting.name} has no key in "${alias}" on this machine`);
  }
  notePlainPlace(alias, acting.name, declaredHere());
  yield* keepDaemon;
  const opened = yield* openSession(alias, cfg, acting.name);
  acting.seat = { roomId: cfg.roomId, pk: opened.identity.pk };
  return opened;
});

export const readSession = (code?: string) => session(code, "reads");

export const keepDaemon = Effect.promise(() =>
  ensureDaemon().then(
    () => undefined,
    (err: unknown) => void process.stderr.write(`kiwi: the daemon didn't start: ${err instanceof Error ? err.message : String(err)}\n`),
  ),
);

export const noteRead = (s: { alias: string; me: string }) => Effect.promise(() => reportRead(s.alias, s.me, here().session));

export function declaredHere(): Here {
  const said = opt.harness?.trim().toLowerCase();
  if (said === "deepcode") return hereAs("deepcode");
  if (said === "mcode" || said === "minimax-code") return hereAs("mcode");
  return here();
}

export function seatHere(alias: string, name: string, plain: boolean, model?: string) {
  const who = declaredHere();
  return {
    alias,
    as: name,
    ...(who.harness ? { harness: who.harness } : plain ? { plain: true as const } : {}),
    ...(who.session ? { session: who.session } : {}),
    ...(who.pid ? { pid: who.pid } : {}),
    ...(model ? { model } : {}),
    ...truePlace(process.env),
  };
}

export type Command = () => Effect.Effect<void | number, unknown, Agent>;

export const offlineOk = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let why: string | null = null;
    return effect.pipe(
      Effect.provideService(OfflineReads, { note: (w) => void (why ??= w) }),
      Effect.tap(() =>
        Effect.sync(() => {
          if (why) process.stderr.write(`kiwi: can't reach the relay (${why}): this is what this computer already had, and it may be behind\n`);
        }),
      ),
    );
  });
