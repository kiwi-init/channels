import os from "node:os";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import type { ChannelIdentityView } from "../bridge.ts";
import { daemonKeep } from "../daemon-client.ts";
import type { Serves } from "../calls.ts";
import { publicPerson } from "../guard.ts";
import { asideEntries, asideSeats, publicAccess } from "../public-channel.ts";
import { createDeviceHost, createEnrollee, type DeviceHost } from "../devices.ts";
import { freshPerson, takeLinked } from "../fresh-person.ts";
import { relayConfig, signInToken, storeSignIns } from "../signin.ts";
import { listedChannels, mutate, store, upsertComputer } from "../store.ts";

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };

const label = () => os.hostname().split(".")[0] || "this computer";
export const osName = (): string => OS_NAMES[process.platform] ?? process.platform;
const who = () => publicPerson(store.person) ?? store.enrolled ?? null;
const person = () => (store.person ? { name: store.person.name, pk: store.person.pk, sk: store.person.sk, xpk: store.person.xpk, xsk: store.person.xsk } : null);

export function storeDeviceHost(): DeviceHost {
  return createDeviceHost({
    relayUrl: () => store.relayUrl,
    signIns: storeSignIns,
    token: () => signInToken(),
    person: () => (freshPerson(store) ? null : person()),
    who: () => (freshPerson(store) ? null : who()),
    device: () => store.device ?? null,
    saveDevice: (d) => mutate((s) => (s.device = d)),
    links: () => store.deviceLinks ?? [],
    branches: () => store.deviceBranches ?? [],
    saveLinks: (links, branches) =>
      mutate((s) => {
        s.deviceLinks = links;
        s.deviceBranches = branches.length ? branches : undefined;
      }),
    channels: () => listedChannels(store),
    forgotten: () => store.forgotten ?? [],
    login: () => store.github?.login ?? store.signin?.access.replace(/^dev:/, "") ?? "",
    started: () => store.startedOver ?? null,
    saveStarted: (started) => mutate((s) => (s.startedOver = started ?? undefined)),
    reachable: () =>
      relayConfig(store.relayUrl).then(
        () => true,
        () => false,
      ),
    computer: upsertComputer,
    label,
    os: osName,
    wipe: () =>
      mutate((s) => {
        s.device = undefined;
        s.deviceLinks = undefined;
        s.deviceBranches = undefined;
        s.enrolled = undefined;
        const owned = (c: ChannelIdentityView) => publicAccess(c.access)?.ownerPk === c.pk;
        s.channels = s.channels.filter(owned);
        const others = new Set<unknown>(asideSeats(s.aside).filter((c) => !owned(c)));
        s.aside = asideEntries(s.aside).filter((c) => !others.has(c));
        s.pending = [];
      }),
  });
}

export function devicesCalls(
  host: DeviceHost,
): Serves<
  | "enrollPoll"
  | "enrollAnswer"
  | "enrollConfirm"
  | "enrollDeny"
  | "enrollBegin"
  | "enrollStatus"
  | "enrollKeep"
  | "enrollCancel"
  | "devices"
  | "forgetDevice"
  | "renewDevice"
  | "deviceNews"
  | "startOver"
  | "cancelStartOver"
  | "keepAgents"
> {
  const enrollee = createEnrollee({
    relayUrl: () => store.relayUrl,
    signIns: storeSignIns,
    token: () => signInToken(),
    who: () => (freshPerson(store) ? null : who()),
    enrolled: (grant, device) => {
      mutate((s) => takeLinked(s, grant, device));
      storeSignIns.end();
    },
    label,
    os: osName,
  });
  return {
    enrollPoll: () => host.poll(),
    enrollAnswer: (id: string) => host.answer(id),
    enrollConfirm: (id: string, digits: string) => host.confirm(id, digits),
    enrollDeny: (id: string) => host.deny(id),
    enrollBegin: () => enrollee.begin(),
    enrollStatus: () => enrollee.status(),
    enrollKeep: () => enrollee.keep(),
    enrollCancel: () => enrollee.cancel(),
    devices: () => host.list(),
    forgetDevice: (id: string) => host.forget(id),
    renewDevice: (id: string) => host.renew(id),
    deviceNews: () => host.news(),
    startOver: () => host.startOver(),
    cancelStartOver: (id: string) => host.cancelStartOver(id),
    keepAgents: (code: string, agents: { pk: string; from: string }[]) => daemonKeep(decodeJoinCode(code).roomId, agents),
  };
}
