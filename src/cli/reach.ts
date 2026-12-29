import * as Effect from "effect/Effect";
import { connect } from "node:net";
import { ChannelGone, reason, RelayError, type Channel } from "@kiwi/core/client.ts";

const ONE_TRY_MS = 10_000;
export const BETWEEN_TRIES_MS = 2_000;
export const TRIES_FOR_MS = 30_000;

export type Reach = { kind: "there" } | { kind: "away"; why: string };

export const throughProxy = (relay: string): boolean => {
  const kind = new URL(relay).protocol === "https:" ? "https_proxy" : "http_proxy";
  return !!(process.env[kind] || process.env[kind.toUpperCase()]);
};

export type RelayHas = { kind: "yes" } | { kind: "no" } | { kind: "away"; why: string };

export const relayHas = (ch: Channel) =>
  ch.fx.head().pipe(
    Effect.as<RelayHas>({ kind: "yes" }),
    Effect.timeoutOrElse({ duration: ONE_TRY_MS, orElse: () => Effect.succeed<RelayHas>({ kind: "away", why: `no answer in ${ONE_TRY_MS / 1000}s` }) }),
    Effect.catch((e) => Effect.succeed<RelayHas>(e instanceof ChannelGone ? { kind: "no" } : e instanceof RelayError && e.tagged ? { kind: "yes" } : { kind: "away", why: reason(e) })),
  );

const later = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export function reach(relay: string, ms = ONE_TRY_MS): Promise<Reach> {
  const { hostname, port, protocol } = new URL(relay);
  return new Promise((done) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port) || (protocol === "https:" ? 443 : 80) });
    const timer = setTimeout(() => end({ kind: "away", why: `no connection in ${ms / 1000}s` }), ms);
    const end = (r: Reach) => {
      clearTimeout(timer);
      socket.destroy();
      done(r);
    };
    socket.once("connect", () => end({ kind: "there" }));
    socket.once("error", (e) => end({ kind: "away", why: e.message }));
  });
}

export async function reachWithin(relay: string, forMs = TRIES_FOR_MS, everyMs = BETWEEN_TRIES_MS): Promise<Reach> {
  const end = Date.now() + forMs;
  for (;;) {
    const last = Date.now() >= end;
    const r = await reach(relay);
    if (r.kind === "there" || last) return r;
    await later(Math.min(everyMs, Math.max(0, end - Date.now())));
  }
}
