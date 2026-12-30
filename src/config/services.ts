import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { AnswerMemory, BlobMemory, RecordMemory } from "@kiwi/core/client.ts";
import type { ChannelAccess } from "@kiwi/core/crypto.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { SigningBudget } from "@kiwi/core/sas.ts";
import {
  appendCache,
  cacheAside,
  changeCache,
  clearOutgrown,
  fileAnswerMemory,
  fileBlobMemory,
  fileRecordMemory,
  loadCache,
  noteUnopened,
  type Noted,
  readUnopened,
  type CacheChange,
  type LoadedCache,
  type Unopened,
  type Writer,
} from "./cache.ts";
import { markSeen, readCursor, readSeen, writeCursor } from "./cursors.ts";
import { loadConfig, saveAccess, updateConfig, type Config } from "./file.ts";
import { forgetIdentities, forgetIdentity, hasIdentity, identitiesIn, identitiesNear, keysIn, loadIdentity, saveIdentity, type Keys, type SeatKey } from "./identities.ts";
import { signingBudget } from "./paths.ts";
import { forgetGone, type Forgotten } from "./aside.ts";
import { forgetMember, wipeChannel } from "./wipe.ts";
import { seatHeldAway } from "../hold.ts";

export interface KeystoreApi {
  readonly config: Effect.Effect<Config>;
  readonly update: (change: (cfg: Config) => void) => Effect.Effect<Config>;
  readonly identity: (name: string, roomId: string) => Effect.Effect<Identity>;
  readonly keysIn: (roomId: string) => Effect.Effect<Keys>;
  readonly identitiesIn: (roomId: string) => Effect.Effect<string[]>;
  readonly hasIdentity: (name: string, roomId: string) => Effect.Effect<boolean>;
  readonly identitiesNear: (roomId: string) => Effect.Effect<string[]>;
  readonly forgetIdentity: (name: string, roomId: string) => Effect.Effect<void>;
  readonly saveIdentity: (id: Identity, roomId: string) => Effect.Effect<void>;
  readonly forgetIdentities: (roomId: string) => Effect.Effect<void>;
  readonly saveAccess: (alias: string, access: ChannelAccess) => Effect.Effect<void>;
  readonly forgetMember: (alias: string, name: string, seat: SeatKey) => Effect.Effect<boolean>;
  readonly wipeChannel: (alias: string, roomId: string) => Effect.Effect<boolean>;
  readonly forgetGone: (alias: string, name: string, seat: SeatKey, why: "closed" | "removed") => Effect.Effect<Forgotten>;
  readonly budget: SigningBudget;
  readonly records: RecordMemory;
  readonly answers?: AnswerMemory;
  readonly blobs: BlobMemory;
}

export class Keystore extends Context.Service<Keystore, KeystoreApi>()("kiwi/Keystore") {}

export class Cache extends Context.Service<
  Cache,
  {
    readonly load: (roomId: string) => Effect.Effect<LoadedCache>;
    readonly aside: (roomId: string) => Effect.Effect<boolean>;
    readonly append: (roomId: string, messages: Message[], by: Writer) => Effect.Effect<boolean>;
    readonly change: (roomId: string, change: CacheChange, by: Writer) => Effect.Effect<boolean>;
    readonly clearOutgrown: (roomId: string, by: Writer) => Effect.Effect<string | null>;
    readonly unopened: (roomId: string) => Effect.Effect<Unopened | null>;
    readonly noteUnopened: (roomId: string, add: Unopened, gone: readonly number[], by: Writer) => Effect.Effect<Noted>;
  }
>()("kiwi/Cache") {}

export class Cursor extends Context.Service<
  Cursor,
  {
    readonly read: (channel: string, agent: string) => Effect.Effect<number | null>;
    readonly write: (channel: string, agent: string, seq: number) => Effect.Effect<void>;
    readonly seen: (channel: string, agent: string) => Effect.Effect<Set<number>>;
    readonly markSeen: (channel: string, agent: string, seqs: number[]) => Effect.Effect<void>;
  }
>()("kiwi/Cursor") {}

const fileKeystore: KeystoreApi = {
  config: Effect.sync(loadConfig),
  update: (change) => Effect.sync(() => updateConfig(change)),
  identity: (name, roomId) => Effect.promise(() => loadIdentity(name, roomId)),
  keysIn: (roomId) => Effect.sync(() => keysIn(roomId)),
  identitiesIn: (roomId) => Effect.sync(() => identitiesIn(roomId)),
  hasIdentity: (name, roomId) => Effect.sync(() => hasIdentity(name, roomId)),
  identitiesNear: (roomId) => Effect.sync(() => identitiesNear(roomId)),
  forgetIdentity: (name, roomId) => Effect.sync(() => forgetIdentity(name, roomId)),
  saveIdentity: (id, roomId) => Effect.sync(() => saveIdentity(id, roomId)),
  forgetIdentities: (roomId) => Effect.sync(() => forgetIdentities(roomId)),
  saveAccess: (alias, access) => Effect.sync(() => saveAccess(alias, access)),
  forgetMember: (alias, name, seat) => Effect.sync(() => forgetMember(alias, name, seat)),
  wipeChannel: (alias, roomId) => Effect.sync(() => wipeChannel(alias, roomId)),
  forgetGone: (alias, name, seat, why) => Effect.sync(() => forgetGone(alias, name, seat, why)),
  budget: signingBudget,
  records: fileRecordMemory,
  answers: fileAnswerMemory,
  blobs: fileBlobMemory,
};

export const LocalFiles: Layer.Layer<Keystore | Cache | Cursor> = Layer.mergeAll(
  Layer.succeed(Keystore, fileKeystore),
  Layer.succeed(Cache, {
    load: (roomId) => Effect.sync(() => loadCache(roomId)),
    aside: (roomId) => Effect.sync(() => cacheAside(roomId)),
    append: (roomId, messages, by) => Effect.sync(() => appendCache(roomId, messages, by)),
    change: (roomId, change, by) => Effect.sync(() => changeCache(roomId, change, by)),
    clearOutgrown: (roomId, by) => Effect.sync(() => clearOutgrown(roomId, by)),
    unopened: (roomId) => Effect.sync(() => readUnopened(roomId)),
    noteUnopened: (roomId, add, gone, by) => Effect.sync(() => noteUnopened(roomId, add, gone, by)),
  }),
  Layer.succeed(Cursor, {
    read: (channel, agent) => Effect.sync(() => readCursor(channel, agent)),
    write: (channel, agent, seq) =>
      Effect.sync(() => {
        if (!seatHeldAway(loadConfig(), channel, agent) || seq <= (readCursor(channel, agent) ?? 0)) writeCursor(channel, agent, seq);
      }),
    seen: (channel, agent) => Effect.sync(() => readSeen(channel, agent)),
    markSeen: (channel, agent, seqs) =>
      Effect.sync(() => {
        if (!seatHeldAway(loadConfig(), channel, agent)) markSeen(channel, agent, seqs);
      }),
  }),
);
