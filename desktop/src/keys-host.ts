import { claimDevice } from "@kiwi/core/devices.ts";
import { deniedIn } from "@kiwi/core/device-standings.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import type { JoinClaims } from "@kiwi/core/membership.ts";
import { tokenForRelay } from "./github-flow.ts";
import { acceptSeat, putAside, settleSeat, takeBack, withAccess, withClosing } from "./guard.ts";
import type { KeysToHost } from "./keys-server.ts";
import { publicAccess } from "./public-channel.ts";
import type { ChannelIdentityView } from "./bridge.ts";
import { mutate, store, type StoreFile } from "./store.ts";

export type KeysAsk = Exclude<KeysToHost, { type: "flushed" | "trouble" | "pong" }>;

export interface KeysAnswer {
  error?: string;
  claim?: JoinClaims | null;
  token?: string | null;
  settled?: boolean;
}

const FORGOTTEN_KEPT = 50;

function forgetSeat(s: StoreFile, code: string): void {
  const room = publicAccess(s.channels.find((c) => c.code === code && c.access)?.access)?.roomId;
  if (room) s.forgotten = [...(s.forgotten ?? []).filter((x) => x !== room), room].slice(-FORGOTTEN_KEPT);
  s.channels = s.channels.filter((c) => c.code !== code);
}

function saveSeat(s: StoreFile, entry: ChannelIdentityView, approvedRequest: string | undefined): void {
  s.channels = acceptSeat(s.channels, entry, approvedRequest);
  const room = publicAccess(entry.access)?.roomId;
  if (room && s.forgotten) s.forgotten = s.forgotten.filter((x) => x !== room);
}

const held = (s: StoreFile) => ({ channels: s.channels, aside: s.aside });

export function answerKeys(m: KeysAsk, done: (extra?: KeysAnswer) => void): void {
  const fail = (e: unknown) => done({ error: e instanceof Error ? e.message : String(e) });
  try {
    switch (m.type) {
      case "save":
        mutate((s) => saveSeat(s, m.entry, m.approvedRequest));
        return done();
      case "access":
        mutate((s) => (s.channels = withAccess(s.channels, m.code, m.pk, m.access)));
        return done();
      case "forget":
        mutate((s) => forgetSeat(s, m.code));
        return done();
      case "settle": {
        const { how } = m;
        const settled = () => settleSeat(store.channels, m.code, how, store.relayUrl);
        if (!settled()) return done({ settled: false });
        mutate((s) => (s.channels = settleSeat(s.channels, m.code, how, s.relayUrl) ?? s.channels));
        return done({ settled: true });
      }
      case "aside":
        mutate((s) => Object.assign(s, putAside(held(s), m.code, s.relayUrl)));
        return done();
      case "back":
        mutate((s) => Object.assign(s, takeBack(held(s), m.code, s.relayUrl)));
        return done();
      case "closing":
        mutate((s) => (s.channels = withClosing(s.channels, m.code, m.on)));
        return done();
      case "githubToken":
        return void tokenForRelay(store.relayUrl, store.github).then((token) => done({ token }), fail);
      case "prove":
        if (store.device && store.deviceLinks?.length && !deniedIn({ links: store.deviceLinks, branches: store.deviceBranches ?? [] }, store.device.pk))
          return void claimDevice(store.device, store.deviceLinks, decodeJoinCode(m.code).roomId, m.memberPk).then((device) => done({ claim: { device } }), fail);
        return done({ claim: null });
    }
  } catch (e) {
    fail(e);
  }
}
