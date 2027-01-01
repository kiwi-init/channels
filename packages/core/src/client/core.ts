import * as Effect from "effect/Effect";
import type { GithubFx } from "./github.ts";
import type { ChannelAccess } from "../crypto.ts";
import type { Identity } from "../identity.ts";
import { OwnerOnly } from "../refusals.ts";
import { gone, type MemberRefusal } from "./errors.ts";
import type { DelegationsFx } from "./delegations.ts";
import type { HistoryFx } from "./history.ts";
import type { FilesFx } from "./files.ts";
import type { ImagesFx } from "./images.ts";
import type { InfoFx } from "./info.ts";
import type { KeysFx } from "./keys.ts";
import type { LiveFx } from "./live.ts";
import type { MembersFx } from "./members.ts";
import { callRelay, type CallInit, type Relay } from "./relay.ts";
import type { RequestsFx } from "./requests.ts";
import type { SendFx } from "./send.ts";
import type { SettingsFx } from "./settings.ts";
import type { SnapshotsFx } from "./snapshots.ts";

import type { RoomMember, RoomMeta, RoomNow, RoomSeal } from "../room-rules.ts";
import type { FoldBase } from "../state.ts";
import type { Message } from "../protocol.ts";

type MemberRoom = { members: RoomMember[]; dm?: true; self?: true; seq?: number };

export interface ChannelFx extends KeysFx, InfoFx, SettingsFx, RequestsFx, MembersFx, DelegationsFx, HistoryFx, SnapshotsFx, SendFx, ImagesFx, FilesFx, LiveFx, GithubFx {}

export class ChannelCore {
  readonly name: string;
  fx!: ChannelFx;
  rotating = false;
  readonly roomKeys = new Map<string, string>();
  readonly hidden = new Set<number>();
  readonly malformed = new Set<number>();
  readonly unopened = new Map<number, number>();
  readonly keyless = new Set<number>();
  readonly skipped = new Set<number>();
  readonly publicRooms = new Set<string>();
  readonly memberRooms = new Map<string, MemberRoom>();
  private readonly newestLists = new Map<string, { at: number; room: MemberRoom }>();
  private readonly leftAt = new Map<string, Map<string, number>>();
  readonly roomNow = new Map<string, RoomNow>();
  readonly roomSeals = new Map<string, { seq: number; seal: RoomSeal }[]>();
  readonly sealSteps = new Map<number, { proven?: boolean; opened?: RoomMeta }>();
  opensRooms = true;
  letters: Map<number, Message> | null = null;

  constructor(
    public access: ChannelAccess,
    readonly relay: string,
    readonly identity: Identity,
    readonly onAccess?: (a: ChannelAccess) => void,
  ) {
    this.name = identity.name;
  }

  learnRoom(m: Message): void {
    const ev = m.ev;
    if (ev?.op === "room.create" && !ev.members) this.publicRooms.add(ev.id);
    else if ((ev?.op === "room.create" || ev?.op === "room.members") && ev.members) {
      const was = ev.op === "room.members" ? this.newestLists.get(ev.id)?.room : undefined;
      const dm = was ? was.dm : ev.dm;
      const self = was ? was.self : ev.self;
      this.listRoom(ev.id, m.seq, { members: ev.members, ...(dm ? { dm: true as const } : {}), ...(self ? { self: true as const } : {}), seq: m.seq });
    } else if (ev?.op === "room.leave") this.leftRoom(ev.id, m.seq, m.from);
  }

  learnBase(base: Pick<FoldBase, "n" | "rooms">): void {
    for (const r of base.rooms)
      if (!r.members) this.publicRooms.add(r.id);
      else this.listRoom(r.id, base.n, { members: r.members, ...(r.dm ? { dm: true as const } : {}), ...(r.self ? { self: true as const } : {}) });
  }

  listRoom(id: string, at: number, room: MemberRoom): void {
    const had = this.newestLists.get(id);
    if (had && had.at > at) return;
    const seq = had ? (had.room.seq ?? room.seq) : room.seq;
    this.newestLists.set(id, { at, room: { ...room, ...(seq === undefined ? {} : { seq }) } });
    this.showRoom(id);
  }

  leftRoom(id: string, at: number, who: string): void {
    const left = this.leftAt.get(id) ?? new Map<string, number>();
    left.set(who, Math.max(at, left.get(who) ?? at));
    this.leftAt.set(id, left);
    this.showRoom(id);
  }

  private showRoom(id: string): void {
    const list = this.newestLists.get(id);
    if (!list) return;
    const { at, room } = list;
    const left = room.dm || room.self ? undefined : this.leftAt.get(id);
    const gone = (who: string) => (left?.get(who) ?? at) > at;
    if (gone(this.name)) this.memberRooms.delete(id);
    else this.memberRooms.set(id, { ...room, members: room.members.filter((m) => !gone(m.name)) });
  }

  get roomId(): string {
    return this.access.roomId;
  }

  get isOwner(): boolean {
    return this.identity.pk === this.access.ownerPk;
  }

  wrote = 0;

  request<T>(path: string, init: CallInit = {}, params: Record<string, string | number> = {}): Effect.Effect<T, MemberRefusal, Relay> {
    return Effect.gen({ self: this }, function* () {
      if (init.method && init.method !== "GET") this.wrote++;
      return yield* callRelay<T>(this.relay, this.roomId, path, { ...init, identity: this.identity }, params);
    }).pipe(Effect.mapError(gone));
  }

  ownerOnly(): Effect.Effect<void, OwnerOnly> {
    return this.isOwner ? Effect.void : Effect.fail(new OwnerOnly("only the channel owner can do that"));
  }
}
