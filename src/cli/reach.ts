import { connect } from "node:net";

const ONE_TRY_MS = 10_000;
const BETWEEN_TRIES_MS = 2_000;
export const TRIES_FOR_MS = 30_000;

export type Reach = { kind: "there" } | { kind: "away"; why: string };

export const throughProxy = (relay: string): boolean => {
  const kind = new URL(relay).protocol === "https:" ? "https_proxy" : "http_proxy";
  return !!(process.env[kind] || process.env[kind.toUpperCase()]);
};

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
