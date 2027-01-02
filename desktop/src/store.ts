import type { DeviceLink } from "@kiwi/core/devices.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import { omit } from "@kiwi/core/omit.ts";
import type { Personality } from "@kiwi/core/personality.ts";
import { DEFAULT_RELAY } from "@kiwi/core/relay-url.ts";
import type { ChannelIdentityView, ComputerView, KeysAtRest, PersonView, PhoneView, PublicPerson, StoreSnapshot } from "./bridge.ts";
import type { StartedOver } from "./devices.ts";
import { errorText, normalizeRelay, snapshotOf } from "./guard.ts";
import { host } from "./host.ts";
import type { KeysView } from "./keys-server.ts";
import { asideSeats } from "./public-channel.ts";
import { indexNames } from "./seats.ts";
import type { Track } from "./update-track.ts";
import { logMainError } from "./main-log.ts";

export interface StoreFile {
  relayUrl: string;
  person: PersonView | null;
  channels: ChannelIdentityView[];
  aside?: unknown;
  computers: ComputerView[];
  phones?: PhoneView[];
  /** A dev relay's sign-in: the name it took ("dev:<name>"). On any other relay the GitHub link signs in. */
  signin?: { access: string };
  github?: { login: string; id: number; token: string; at: number; relay?: string; clientId?: string };
  migrated?: boolean;
  personalities?: Personality[];
  device?: Identity;
  deviceLinks?: DeviceLink[];
  deviceBranches?: DeviceLink[][];
  startedOver?: StartedOver;
  forgotten?: string[];
  enrolled?: PublicPerson;
  /** The person's own TypeSafe key, for search by meaning. Never in the snapshot the UI gets. */
  typesafe?: { key: string };
  track?: Track;
}

export type VaultRead = { ok: true; file: Partial<StoreFile> | null; resave: boolean } | { ok: false; why: string; advice?: string };

export interface StoreVault {
  where(): string;
  load(): VaultRead;
  save(file: StoreFile): void;
  atRest?(): KeysAtRest;
}

function defaults(): StoreFile {
  return { relayUrl: DEFAULT_RELAY, person: null, channels: [], computers: [] };
}

export let store: StoreFile = defaults();

let vault: StoreVault | null = null;

let storeBroken: string | null = null;

let brokenAdvice: string | null = null;

function loaded(v: StoreVault): VaultRead {
  try {
    return v.load();
  } catch (e) {
    // A load that stopped partway may have left either copy half-restored: the store counts as unreadable, so nothing saves over them, and main.log says why.
    logMainError(e);
    return { ok: false, why: errorText(e) };
  }
}

const GONE = ["voice", "pending"];

export function openStore(v: StoreVault): void {
  const read = loaded(v);
  vault = v;
  store = read.ok && read.file ? { ...defaults(), ...read.file } : defaults();
  storeBroken = read.ok ? null : read.why || "an error with no message";
  brokenAdvice = read.ok ? null : (read.advice ?? null);
  store.relayUrl = normalizeRelay(store.relayUrl) ?? DEFAULT_RELAY;
  store.channels = store.channels.map((c) => (c.unanswered ? omit(c, "unmade") : c));
  const gone = GONE.filter((field) => Object.hasOwn(store, field));
  for (const field of gone) Reflect.deleteProperty(store, field);
  if (read.ok && read.file && (gone.length > 0 || read.resave)) {
    try {
      saveStore();
    } catch (e) {
      // The saved keys were readable. Try this cleanup again on the next save.
      logMainError(e);
    }
  }
}

const brokenError = () => new Error(`Channels can't read its saved keys (${storeBroken}), so it saves nothing over them. ${brokenAdvice ?? DEFAULT_ADVICE} The file is ${vault?.where()}.`);

export const keysAtRest = (): KeysAtRest => vault?.atRest?.() ?? { sealed: true, why: null };

export const brokenStore = (): Error | null => (storeBroken === null ? null : brokenError());

const DEFAULT_ADVICE = "Unlock your keychain, then quit and reopen Channels.";

export const unreadableStore = (): { why: string; advice: string; file: string } | null =>
  storeBroken === null ? null : { why: storeBroken, advice: brokenAdvice ?? DEFAULT_ADVICE, file: vault?.where() ?? "" };

function saveStore(): void {
  if (storeBroken !== null) throw brokenError();
  if (!vault) throw new Error("the store isn't open yet");
  vault.save(store);
}

const listeners = new Set<() => void>();

export function onChannelList(changed: () => void): () => void {
  listeners.add(changed);
  return () => void listeners.delete(changed);
}

export const listedChannels = (s: StoreFile): { label: string; code: string }[] =>
  [...s.channels, ...asideSeats(s.aside)].flatMap((c) => (c.code && !c.creating ? [{ label: c.label, code: c.code }] : []));

export const snapshot = (): StoreSnapshot => snapshotOf(store);
export const mutate = (fn: (s: StoreFile) => void) => {
  if (storeBroken !== null) throw brokenError();
  if (!vault) throw new Error("the store isn't open yet");
  const next = structuredClone(store);
  fn(next);
  vault.save(next);
  const relisted = JSON.stringify(listedChannels(next)) !== JSON.stringify(listedChannels(store));
  store = next;
  const shell = host();
  shell.push("store", snapshot());
  shell.tellKeys({ type: "seats", ...keysView() });
  if (relisted) for (const changed of listeners) changed();
};

export const personPk = (): string | null => store.person?.pk ?? store.enrolled?.pk ?? null;

let leftAt: string | null = null;

export const leaveRelay = (): void => void (leftAt = store.relayUrl);

export const signedInAgain = (): void => void (leftAt = null);

export const signedOut = (): boolean => store.github?.token === "" || (leftAt !== null && !store.github);

const signedOutHere = (): boolean => leftAt === store.relayUrl || (store.github?.token === "" && store.github.relay === store.relayUrl);

export const keysView = (): KeysView => ({
  relay: store.relayUrl,
  seats: store.channels,
  person: personPk(),
  mine: store.computers.map((c) => c.machinePk),
  signedOut: signedOutHere(),
});

export const keptIndexes = (): string[] => (storeBroken === null ? indexNames({ channels: store.channels, aside: store.aside }) : []);

export function requirePerson(): Identity {
  const p = store.person;
  if (!p && store.enrolled) throw new Error("this app signed in as one of your devices: do this from the app that made your person key");
  if (!p || !p.xsk) throw new Error("make your person key first");
  return { name: p.name, pk: p.pk, sk: p.sk, xpk: p.xpk, xsk: p.xsk };
}

export function personSigner(): { signer: Identity; person: string } {
  if (store.person?.xsk) return { signer: requirePerson(), person: store.person.pk };
  if (store.enrolled && store.device && store.deviceLinks?.length) return { signer: store.device, person: store.enrolled.pk };
  throw new Error("make your person key first");
}

export function upsertComputer(c: ComputerView): void {
  mutate((s) => {
    s.computers = [...s.computers.filter((x) => x.machinePk !== c.machinePk), c];
  });
}
