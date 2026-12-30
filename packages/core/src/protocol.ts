// Wire protocol shared by the relay, the CLI and the web app.
//
// The relay only ever sees opaque envelopes: a sequence number, a timestamp,
// and AES-GCM ciphertext. Everything meaningful (sender, recipients, body,
// coordination events, signatures) lives inside the encrypted payload.

import { wellFormedArtifact, wellFormedCheck, wellFormedRunId, type CheckArtifact, type CheckAsk } from "./checks.ts";
import { fieldOf, missed, textWhy, watchMisses } from "./text-limit.ts";
import { wellFormedStepEdit, wellFormedStepId, wellFormedStepLanded, wellFormedStepSpecs, type StepEdit, type StepLanded, type StepSpec } from "./steps.ts";
import { DEVICE_BRANCHES_MAX, DEVICE_LIST_MAX, type DeviceLink } from "./devices.ts";
import { wellFormedSnapshot, type SnapshotFacts } from "./task-snapshot.ts";
import { isHoldId, isTaskPlace, type TaskPlace } from "./task-place.ts";
import { cleanPersona, type Persona } from "./personality.ts";
import { permissionChoices, wellFormedPermission, wellFormedPermReply, wellFormedSettled, type PermissionReply, type PermissionSettled, type PermissionShown } from "./permission.ts";

import { MAX_ROOM_MEMBERS, type RoomMember, type RoomMeta } from "./room-rules.ts";
import { parseOccurrence, wellFormedDaily, type CheckpointDaily } from "./checkpoint-schedule.ts";

const sealedBox = (x: unknown): boolean =>
  !!x && typeof x === "object" && typeof (x as { iv?: unknown }).iv === "string" && typeof (x as { ct?: unknown }).ct === "string" && (x as { ct: string }).ct.length <= 64_000;
export const POWERS = ["addsAgents", "answersDecisions", "managesAgents"] as const;
export type Power = (typeof POWERS)[number];

export const powerChange = (ev: { power?: Power; on?: boolean; managesAgents?: boolean }): { power: Power; on: boolean } => ({ power: ev.power ?? "managesAgents", on: ev.on ?? !!ev.managesAgents });
export const PROTOCOL_VERSION = 1;

/** Largest ciphertext (base64) the relay accepts for a single message. */
export const MAX_CT_LENGTH = 512 * 1024;
export const MAX_IV_LENGTH = 64;
export const MAX_BODY_LENGTH = 100_000;
export const PAGE_BYTES = 4 * 1024 * 1024;

export const MAX_SNAPSHOT_LENGTH = 1536 * 1024;
export const SNAPSHOT_TOO_LARGE = "the snapshot is too large to store";

export const SNAPSHOT_EVERY = 500;

/** Largest raw image (per file) a client will attach: must survive two base64 trips inside this budget. */
export const MAX_IMAGE_BYTES = 256 * 1024;

/** Raster images a message or an icon may carry. SVG is never one: it can carry script. */
export const RASTER_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type RasterMime = (typeof RASTER_MIMES)[number];

/** Whether `mime` is one of the raster types. */
export function isRasterMime(mime: string): mime is RasterMime {
  return (RASTER_MIMES as readonly string[]).includes(mime);
}

/** The robot heads a channel can wear, by colour, in the order the app shows them. */
export const ROBOT_FACES = ["blue", "purple", "red", "lime", "orange", "sky", "mint", "pink", "lilac", "teal", "gold", "coral"] as const;
type RobotFace = (typeof ROBOT_FACES)[number];

/** A channel's icon: one of the robot heads, an emoji, or a small image (never SVG, which can carry script). Sealed like the title. */
export type ChannelIcon = { kind: "robot"; robot: RobotFace } | { kind: "emoji"; emoji: string } | { kind: "image"; mime: RasterMime; data: string };
export const MAX_ICON_BYTES = 32 * 1024;

/** Whether a decrypted icon is one of the two shapes, within limits. */
/** A person's face: a small picture they publish themselves (their GitHub avatar, fetched once by their desktop). */
export type MemberPicture = { mime: RasterMime; data: string };

export const MAX_PICTURE_BYTES = 24 * 1024;

export function wellFormedPicture(x: unknown): x is MemberPicture {
  if (!x || typeof x !== "object") return false;
  const p = x as Record<string, unknown>;
  return (
    typeof p.mime === "string" &&
    isRasterMime(p.mime) &&
    typeof p.data === "string" &&
    p.data.length > 0 &&
    /^[A-Za-z0-9+/]+=*$/.test(p.data) &&
    Math.ceil((p.data.length * 3) / 4) <= MAX_PICTURE_BYTES
  );
}

export function wellFormedIcon(x: unknown): x is ChannelIcon {
  if (!x || typeof x !== "object") return false;
  const i = x as Record<string, unknown>;
  if (i.kind === "robot") return typeof i.robot === "string" && (ROBOT_FACES as readonly string[]).includes(i.robot);
  if (i.kind === "emoji") return typeof i.emoji === "string" && i.emoji.length > 0 && [...new Intl.Segmenter().segment(i.emoji)].length === 1 && i.emoji.length <= 16;
  return i.kind === "image" && typeof i.mime === "string" && isRasterMime(i.mime) && typeof i.data === "string" && Math.ceil((i.data.length * 3) / 4) <= MAX_ICON_BYTES;
}

/** Most images on one message. */
export const MAX_IMAGES = 8;

/** Largest ephemeral (unstored) frame. */
export const MAX_EPH_LENGTH = 4 * 1024;

export const MAX_DOC_SNAP_LENGTH = 2 * 1024 * 1024;
const MAX_DOC_THREAD = 200;
export const DOC_COMPACT_BYTES = 256 * 1024;
export const DOC_COMPACT_UPDATES = 500;
export const MAX_DOC_LOG_BYTES = 1024 * 1024;
export const MAX_DOC_LOG_UPDATES = 5_000;
export const MAX_DOC_THREADS = 32;
export const DOC_COMPACT = "this thread's doc is full; post a snapshot first";
export const DOC_PRUNE_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_DOC_PRUNE = 200;
export const DOC_VERSIONS = 10;
export const DOC_VERSION_EVERY_MS = 60 * 60 * 1000;

export const DOC_THREAD_RE = /^[A-Za-z0-9_-]{22}$/;
export const wellFormedThread = (x: unknown): x is string => typeof x === "string" && DOC_THREAD_RE.test(x);

/** Most messages returned by one history read or replayed on connect. */
export const PAGE_LIMIT = 1_000;

export const MORE_REFUSED = "too many page requests; slow down";

export const AFTER_SKEW_MS = 10_000;

export interface SendAfter {
  head: number;
  at: number;
}

export const wellFormedAfter = (x: SendAfter): boolean => Number.isSafeInteger(x.head) && x.head >= 0 && Number.isSafeInteger(x.at) && x.at >= 0;

export interface SlotTake {
  id: string;
  ttl: number;
}

const SLOT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_SLOT_TTL = 24 * 3_600_000;
const MAX_SLOTS_FREED = 8;

export function wellFormedSlot(x: unknown): x is SlotTake {
  if (!x || typeof x !== "object") return false;
  const t = x as Record<string, unknown>;
  return typeof t.id === "string" && SLOT_ID_RE.test(t.id) && Number.isSafeInteger(t.ttl) && (t.ttl as number) >= 1_000 && (t.ttl as number) <= MAX_SLOT_TTL;
}

export const wellFormedSendId = (x: unknown): x is string => typeof x === "string" && SLOT_ID_RE.test(x);

export function wellFormedFreed(x: unknown): x is string[] {
  return Array.isArray(x) && x.length <= MAX_SLOTS_FREED && x.every((id) => typeof id === "string" && SLOT_ID_RE.test(id));
}

/**
 * WebSocket subprotocol. Clients offer [WS_PROTOCOL, token] so the token
 * travels in a header (browsers can't set Authorization on WebSockets, and
 * query strings end up in logs); the relay answers with WS_PROTOCOL alone.
 */
export const WS_PROTOCOL = "channel-one.v1";

/** Heartbeat frames. The relay answers these without waking the room. */
export const PING = '{"t":"ping"}';
export const PONG = '{"t":"pong"}';

/** A stored message as the relay sees it. */
export interface Envelope {
  seq: number;
  ts: number;
  iv: string;
  ct: string;
  /** Key epoch (membership channels): which channel key sealed this message. */
  e?: number;
  occ?: string;
}

/** Frames the relay sends over the WebSocket. */
export type ServerFrame =
  | ({ t: "msg" } & Envelope)
  | { t: "eph"; iv: string; ct: string }
  | { t: "ready"; head: number; more: boolean }
  | { t: "ack"; id: string; seq: number; ts?: number; compact?: true }
  | { t: "err"; error: string; id?: string; tag?: string; retryAfter?: number; th?: string }
  /** Membership channels: the member list changed; refetch it. */
  | { t: "roster" }
  /** Membership channels: the channel key rotated; fetch the new one. */
  | { t: "epoch"; epoch: number }
  /** Membership channels: someone asked to join; the owner should look. */
  | { t: "request" }
  /** The channel's info changed (its icon); refetch it. */
  | { t: "info" }
  /** A member has read everything up to `seq` (their word for it, at the relay's `at`). Older clients ignore it. */
  | ({ t: "read" } & ReadMark)
  /** On connect, before ready: how far each member has read. */
  | { t: "reads"; reads: ReadMark[] }
  | { t: "page" }
  | { t: "head"; seq: number; ts: number }
  | ({ t: "doc" } & DocEnvelope)
  | { t: "doc.ready"; th: string; head: number }
  | { t: "checkpoint"; occurrence: string; due: number };

export interface DocEnvelope {
  th: string;
  dseq: number;
  ts: number;
  iv: string;
  ct: string;
  e: number;
  snap?: true;
}

/** How far one member has read: a seq and when it got there. A number, never content. */
export interface ReadMark {
  pk: string;
  seq: number;
  at: number;
}

/** A read mark as it came off the wire, or null. */
export function wellFormedRead(x: unknown): ReadMark | null {
  const r = x as Partial<ReadMark> | null;
  return r && typeof r.pk === "string" && r.pk.length <= 64 && Number.isSafeInteger(r.seq) && r.seq! > 0 && Number.isSafeInteger(r.at) ? { pk: r.pk, seq: r.seq!, at: r.at! } : null;
}

/**
 * Frames a client sends over the WebSocket. `send` is stored and gets a
 * sequence number; `eph` is relayed to the other sockets and never stored.
 */
export type ClientFrame =
  | { t: "send"; id: string; iv: string; ct: string; e?: number; cid?: string; wake?: string[] }
  | { t: "eph"; iv: string; ct: string }
  /** This member has read up to `seq` (a listener says it on the socket it already has: cheaper than a request). */
  | { t: "read"; seq: number }
  | { t: "more"; since: number }
  | { t: "doc"; id: string; th: string; iv: string; ct: string; e?: number }
  | { t: "doc.snap"; id: string; th: string; upto: number; iv: string; ct: string; e?: number }
  | { t: "doc.sub"; th: string; since: number }
  | { t: "doc.unsub"; th: string };

/** WebSocket close codes the relay uses for membership changes. */
export const CLOSE_REMOVED = 4403;
export const CLOSE_CLOSED = 4410;
export const CLOSE_UPDATE = 4426;

export type GoneHow = "owner" | "left";

export type Verdict = "approved" | "rejected";

export const GONE_WORDS: Record<GoneHow, string> = { owner: "the owner removed this key", left: "this key left the channel" };

export function goneHow(text: string): GoneHow | null {
  if (text.includes(GONE_WORDS.owner)) return "owner";
  if (text.includes(GONE_WORDS.left)) return "left";
  return null;
}

/**
 * Message kinds. Chat kinds carry intent for the reader; "event" marks a
 * coordination event (task, fact, hello, role) whose meaning is in `ev`.
 */
const KINDS = ["msg", "ask", "blocking", "ack", "status", "done", "event"] as const;
export type Kind = (typeof KINDS)[number];
export const CHAT_KINDS: readonly Kind[] = KINDS.filter((k) => k !== "event");

/**
 * A task is open ("todo" on the wire), being done, waiting on its reviewer, or done. "review" only
 * means something for a task with a reviewer.
 */
export const TASK_STATES = ["todo", "doing", "review", "landing", "done"] as const;
/** States older clients still send: blocked folds to doing, cancelled to done (see state.ts). */
const OLD_TASK_STATES = ["blocked", "cancelled"] as const;

export type Landing = "merge" | "release:tag" | `release:npm:${string}` | "run" | "none";
const MERGERS = ["agents", "people"] as const;
export type Merger = (typeof MERGERS)[number];
const NPM_LANDING_RE = /^release:npm:(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@\S+$/;
export const isLanding = (x: unknown): x is Landing => typeof x === "string" && (x === "merge" || x === "release:tag" || x === "run" || x === "none" || NPM_LANDING_RE.test(x));
export const hasLanding = (then: Landing | undefined): boolean => then !== undefined && then !== "none";

/**
 * The colours a person can pick: ids, not values (the web app maps each to its
 * light and dark shades), and few enough to tell apart at avatar size. No two
 * people in a channel share one; their agents wear their person's.
 */
export const COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "indigo", "violet", "pink", "brown"] as const;
export type Color = (typeof COLORS)[number];
export const isColor = (x: unknown): x is Color => typeof x === "string" && (COLORS as readonly string[]).includes(x);
export type TaskState = (typeof TASK_STATES)[number];
export type OldTaskState = (typeof OLD_TASK_STATES)[number];

/** Coordination events. Clients fold these, in sequence order, into shared state. */
export type Event =
  | { op: "hello"; role?: string; about?: string }
  /**
   * A task. `review`: who must approve it before it's done (a member's name, or "*" for anyone who hasn't
   * worked on it). Logs from older clients may also carry `after`, `needs` and `handoff`: they're ignored.
   */
  | { op: "task.add"; title: string; detail?: string; owner?: string; review?: string; issue?: IssueRef; from?: number; then?: Landing; steps?: StepSpec[]; lander?: string; needs?: string[] }
  | { op: "task.claim"; task: number; hold?: string; place?: TaskPlace; on?: number; seen?: number }
  | { op: "task.hold"; task: number; on: number; hold: string; place?: TaskPlace }
  | {
      op: "task.update";
      task: number;
      state?: TaskState | OldTaskState;
      owner?: string | null;
      title?: string;
      detail?: string;
      note?: string;
      review?: string | null;
      claim?: true;
      verdict?: Verdict;
      round?: number;
      at?: string;
      summary?: string;
      body?: "review";
      proof?: { url: string; label?: string };
      run?: { id: string; started?: number };
      areas?: string[];
      needs?: string[];
      checkpoint?: true;
      then?: Landing;
      lander?: string | null;
      close?: string;
      runs?: number[];
      kept?: KeptEvidence;
      link?: number;
      on?: number;
      seen?: number;
      step?: string;
    }
  | { op: "task.first"; task: number; on?: number; seen?: number }
  | { op: "task.nudge"; task: number; mover: string; since: number; step: NudgeStep; day?: number; wake?: WakeSeen; waited?: string }
  | { op: "task.wait"; task: number; reason: string; until?: number; on?: number; seen?: number }
  | { op: "task.wait.end"; task: number; on?: number; seen?: number }
  | { op: "task.wake"; task: number; mover: string; since: number; got: WakeGot }
  | ({ op: "task.snapshot"; task: number; on?: number } & SnapshotFacts)
  | { op: "task.landed"; task: number; artifact: CheckArtifact; on?: number; seen?: number }
  | ({ op: "task.landed"; task: number; on?: number; seen?: number } & StepLanded)
  | { op: "task.steps"; task: number; edit: StepEdit; on?: number; seen?: number }
  | { op: "task.delete"; task: number; why?: string; on?: number; seen?: number; round?: number; at?: string; step?: string }
  /** What a member is and has, said by itself: where it runs, what runs it, what it can use. Shown in People. */
  | ({ op: "card" } & Card)
  /** Claims are gone. Older clients still send these; they fold to nothing. */
  | { op: "claim"; paths: string[]; ttl: number; note?: string; machine?: string; checkout?: string }
  | { op: "release"; paths?: string[] }
  | { op: "fact.set"; key: string; value: string; ttl?: number }
  | { op: "fact.del"; key: string }
  | { op: "lease.take"; name: string; ttl: number; note?: string; task?: number }
  | { op: "lease.free"; name: string }
  /** The owner, or a person who manages agents (on an agent): set a member's role (and rules), or allow the one they asked for. */
  | { op: "role.set"; member: string; role: string | null; about?: string | null }
  /** The owner, or a person who manages agents (on an agent): turn down the role a member asked for. */
  | { op: "role.refuse"; member: string }
  | { op: "power.set"; member: string; pk: string; power?: Power; on?: boolean; managesAgents?: boolean; was: boolean }
  /** Owner only: a member's seat moved to a new key (fingerprints, for the record). */
  | { op: "seat.reclaim"; member: string; from: string; to: string }
  /** A person's colour (null clears it): set by that person, or by the owner for anyone. */
  | { op: "color.set"; member: string; color: Color | null }
  /** A person's picture (null clears it): set by that person only. */
  | { op: "picture.set"; member: string; picture: MemberPicture | null }
  /**
   * Owner only: what a member may do besides read (null: everything). Names the member's key
   * too, so it never carries over to someone admitted under the same name later.
   */
  | { op: "scope.set"; member: string; pk: string; scopes: string[] | null; lead?: boolean; wasLead?: boolean; keepLead?: true; persona?: Persona | null }
  /** Coordinator-only mode is gone. Older logs still carry these; they fold to nothing. */
  | { op: "mode.set"; coordinatorOnly: boolean; strict: boolean }
  /** Owner only: a room in this channel. Its id never changes; the name is a label (room.rename). */
  | { op: "room.create"; id: string; name: string; members?: RoomMember[]; dm?: true; self?: true; forkedFrom?: ForkedFrom }
  | { op: "room.members"; id: string; name: string; members: RoomMember[]; dm?: true; self?: true }
  | { op: "room.seal"; id: string; n: number; keys: string[]; meta: { iv: string; ct: string }; proof?: string }
  | { op: "room.msg"; room: string; n: number; iv: string; ct: string }
  /** Owner only: a room's new name ("general" included; its id stays). */
  | { op: "room.rename"; id: string; name: string }
  | { op: "room.leave"; id: string }
  | { op: "doc.open"; thread: string; th: string }
  | { op: "turn"; session: string; at: number; commit?: string; branch?: string; ok?: boolean; harness?: string; model?: string; cost?: number; tokens?: number }
  /**
   * Owner only: what this channel is for and where its limits are (null clears it). Every agent is
   * shown it as the scope it works within; a request outside it is escalated to a person, not done.
   */
  | { op: "charter.set"; text: string | null }
  | { op: "compact.propose"; summary: string; through: number }
  | { op: "compact"; summary: string; through: number; proposal?: number }
  | { op: "repos.set"; repos: string[] }
  | { op: "github"; items: GithubNote[] }
  /** Owner only: what a connected repo asks before a pull request merges into its default branch, read from GitHub by the owner's app. */
  | { op: "github.rules"; repo: string; branch: string; required: string[]; merge: MergeMethod[] }
  /** Owner only: a published GitHub release of a connected repo, with the commits it added (shas, and the PR numbers their messages name), read by the owner's app. */
  | { op: "github.release"; repo: string; tag: string; at: number; shas: string[]; prs: number[]; gone?: true }
  /**
   * Owner only: stop every agent (on) or let them carry on (off). While on hold, every client refuses
   * an agent's work (tasks, facts, messages to other agents); agents may still answer people.
   */
  | { op: "hold.set"; on: boolean; note?: string }
  | { op: "voice.set"; on: boolean }
  | { op: "github.write.set"; on: boolean }
  | { op: "branch.prefix.set"; prefix: string | null }
  | { op: "quiet.set"; minutes: number }
  | { op: "landing.set"; then: Landing | null; steps?: StepSpec[] }
  | { op: "merges.set"; by: Merger }
  | { op: "review.reset.set"; on: boolean }
  | { op: "numbered.set"; on: boolean }
  /** Whether a person's decision closes only from its card (a tap, or words typed into the card) while a reply typed in the chat stays a reply. */
  | { op: "asks.tap.set"; on: boolean }
  | { op: "main.lead.set"; on: boolean }
  | { op: "checkpoint.daily.set"; daily: CheckpointDaily | null }
  | { op: "checkpoint.ask"; asks: CheckpointOwed[]; unreachable: string[]; occurrence?: string }
  | { op: "review.reset.waive"; member: string; waived: boolean }
  /** The goal a person's message #ask stands for, in plain words, as its tasks' header (null: their own words again). The lead, the owner or who asked names it. */
  | { op: "ask.name"; ask: number; name: string | null }
  | { op: "ask.close"; ask: number; why?: string }
  | { op: "devices"; links: DeviceLink[]; branches?: DeviceLink[][]; keep?: DeviceKeep }
  /**
   * A member's reaction to message #seq: one short emoji per member per message, the latest wins, null
   * takes it back. Not news: it's no unread, no notification, no line in a feed. Its body is throwaway
   * (an older client drops the whole message, body and all, as malformed).
   */
  | { op: "react"; seq: number; emoji: string | null }
  | { op: "msg.edit"; seq: number; body: string }
  | { op: "msg.delete"; seq: number }
  | { op: "member.gone"; member: string; pk: string; why?: string }
  | { op: "member.back"; member: string; pk: string }
  /** An agent's nickname (null: none), from the owner or a person who manages agents; the owner's app re-signs the agent's record with it. */
  | { op: "nickname.set"; member: string; pk: string; nickname: string | null }
  | { op: "spec.set"; ask: number; text: string; v?: number }
  | { op: "spec.approve"; ask: number; v: number }
  | { op: "spec.ready"; ask: number; v: number }
  | { op: "spec.unready"; ask: number; v: number }
  | { op: "spec.result"; ask: number; verdict: SpecVerdict; note?: string }
  | { op: "spec.delete"; ask: number; why?: string }
  | { op: "specs.only.set"; on: boolean }
  | { op: "lead.standby"; name: string; on: boolean }
  | { op: "lead.duty"; to: string; from: number; checkpoint?: string };

export type SpecVerdict = "accepted" | "back" | "dropped";

export interface CheckpointOwed {
  agent: string;
  tasks: number[];
  lead?: true;
}

const MAX_CHECKPOINT_AGENTS = 64;
const MAX_CHECKPOINT_TASKS = 64;

function wellFormedOwed(x: unknown): x is CheckpointOwed {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  if (typeof o.agent !== "string" || !o.agent.trim() || o.agent.length > 64) return false;
  if (!Array.isArray(o.tasks) || o.tasks.length > MAX_CHECKPOINT_TASKS) return false;
  if (!o.tasks.every((t) => Number.isSafeInteger(t) && (t as number) > 0) || new Set(o.tasks).size !== o.tasks.length) return false;
  if (o.lead !== undefined && o.lead !== true) return false;
  return o.tasks.length > 0 || o.lead === true;
}

function wellFormedCheckpointAsk(e: Record<string, unknown>): boolean {
  if (!Array.isArray(e.asks) || !Array.isArray(e.unreachable)) return false;
  if (e.asks.length + e.unreachable.length === 0 || e.asks.length + e.unreachable.length > MAX_CHECKPOINT_AGENTS) return false;
  if (!e.asks.every(wellFormedOwed)) return false;
  if (!e.unreachable.every((u) => typeof u === "string" && !!u.trim() && u.length <= 64)) return false;
  const names = [...(e.asks as CheckpointOwed[]).map((a) => a.agent), ...(e.unreachable as string[])];
  if (new Set(names).size !== names.length) return false;
  return e.occurrence === undefined || parseOccurrence(e.occurrence) !== null;
}

export const MAX_SPEC = 20_000;

export const MAX_NICKNAME = 40;

export const MAX_SPEC_NOTE = 2000;

/** The longest reaction, in UTF-16 units: one emoji, family sequences and flags included. */
const MAX_REACTION = 16;
const GIF_REACTION_RE = /^[a-z0-9][a-z0-9-]{0,23}\/[a-z0-9][a-z0-9-]{0,47}$/;

/** Whether `x` can be a reaction: a short single line with something to see (no letters spelling words, no markup). */
export function wellFormedReaction(x: unknown): x is string {
  if (typeof x !== "string") return false;
  if (GIF_REACTION_RE.test(x)) return true;
  return x.length > 0 && x.length <= MAX_REACTION && x.trim() === x && !/[\u0000-\u001f\u007f<>&"'`\\]/.test(x) && !/[\p{L}\p{N}]/u.test(x);
}

export function isGifReaction(x: string): boolean {
  return GIF_REACTION_RE.test(x);
}

const OVERLAY_OPS: ReadonlySet<string> = new Set(["react", "msg.edit", "msg.delete"]);
const TURN_SESSION_RE = /^[\w.:-]{1,128}$/;
const TURN_COMMIT_RE = /^[0-9a-f]{7,64}$/;

export function isOverlay(m: Pick<Message, "kind" | "ev">): boolean {
  return m.kind === "event" && !!m.ev && OVERLAY_OPS.has(m.ev.op);
}

export function editable(m: Pick<Message, "kind" | "esc" | "choices" | "step" | "stepReply" | "permission" | "perm" | "settled" | "handoff" | "ev">): boolean {
  return (m.kind === "msg" || m.kind === "done") && !m.ev && !m.esc && !m.choices && !m.step && !m.stepReply && !m.permission && !m.perm && !m.settled && !m.handoff;
}

const QUIET_OPS: ReadonlySet<string> = new Set([
  "hello",
  "card",
  "picture.set",
  "react",
  "msg.edit",
  "msg.delete",
  "member.gone",
  "member.back",
  "fact.set",
  "fact.del",
  "lease.take",
  "lease.free",
  "task.claim",
  "claim",
  "release",
  "github.rules",
  "github.release",
  "devices",
  "spec.set",
  "doc.open",
  "task.snapshot",
  "task.hold",
  "turn",
]);

export const isRunning = (i: GithubNote): boolean => (i.event === "check_run" || i.event === "workflow_run") && i.conclusion === undefined;

const nothingNew = (items: readonly GithubNote[]): boolean => items.length > 0 && items.every((i) => isRunning(i) || i.action === GITHUB_SYNCED);

export function isQuiet(m: Pick<Message, "kind" | "ev" | "newer">): boolean {
  return m.kind === "event" && (m.newer !== undefined || (!!m.ev && (QUIET_OPS.has(m.ev.op) || (m.ev.op === "room.create" && m.ev.self === true) || (m.ev.op === "github" && nothingNew(m.ev.items)))));
}

/** A room started from another at a point in time: the original room and that time (ms). */
export interface ForkedFrom {
  room: string;
  at: number;
}

const FORK_ROOM_MAX = 64;

/** A fork mark as an older client may have sent it: kept only when well formed, never a reason to refuse the room. */
export function cleanForkedFrom(x: unknown): ForkedFrom | undefined {
  if (!x || typeof x !== "object") return undefined;
  const f = x as Record<string, unknown>;
  if (typeof f.room !== "string" || !f.room || f.room.length > FORK_ROOM_MAX || /[\u0000-\u001f\u007f]/.test(f.room)) return undefined;
  if (typeof f.at !== "number" || !Number.isSafeInteger(f.at) || f.at < 0) return undefined;
  return { room: f.room, at: f.at };
}

/** What a member says about itself (see the card event). Every field is optional and short. */
export interface Card {
  /** macos, windows, linux. */
  os?: string;
  /** arm64, x64. */
  arch?: string;
  /** What runs the agent: claude-code, codex, gemini, cursor, grok, or anything else. */
  harness?: string;
  /** The model it runs on, as its harness names it (claude-opus-4-1, gpt-5-codex, grok-4…). */
  model?: string;
  /** The machine's CPU ("10 cores · Apple M1 Pro") and memory ("32 GB"): what it can take on. */
  cpu?: string;
  memory?: string;
  /** Tools and capabilities on its machine: docker, gpu, xcode, cargo… */
  tools?: readonly string[];
  /** The repository it works in ("owner/repo") and the branch it's on. */
  repo?: string;
  branch?: string;
  /** Anything else worth knowing about it, in its own words. */
  note?: string;
  fresh?: number;
  session?: string;
}

/** Most tools a card lists. */
export const MAX_TAGS = 40;

const cleanLine = (v: unknown, max: number) =>
  typeof v === "string"
    ? v
        .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

/**
 * A card as someone else said it (a join request carries the asker's): only the fields a card has,
 * each a short single line, tools capped. Anything else is dropped; null when nothing's left.
 */
export function cleanCard(x: unknown): Card | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  const out: Card = {};
  for (const k of ["os", "arch", "harness", "model", "cpu", "memory", "repo", "branch"] as const) {
    const v = cleanLine(r[k], 120);
    if (v) out[k] = v;
  }
  const note = cleanLine(r.note, 500);
  if (note) out.note = note;
  if (Array.isArray(r.tools)) {
    const tools = r.tools
      .map((t) => cleanLine(t, 40))
      .filter(Boolean)
      .slice(0, MAX_TAGS);
    if (tools.length) out.tools = tools;
  }
  return Object.keys(out).length ? out : null;
}

/** Longest charter, in characters: it shares the sealed settings (about 16KB at the relay) with the room list. */
export const MAX_CHARTER = 2000;

export const MAX_SUMMARY = 8000;

export const GITHUB_EVENTS = ["pull_request", "check_run", "push", "workflow_run", "issues"] as const;
export const MAX_GITHUB_ITEMS = 50;
export const GITHUB_SYNCED = "synced";
export const GITHUB_SYNC_LISTS = ["open-prs", "open-issues", "closed-prs", "closed-issues"] as const;
export type GithubSyncList = (typeof GITHUB_SYNC_LISTS)[number];
export const GITHUB_CLOSED_KEEP_MS = 30 * 24 * 3_600_000;

export interface GithubNote {
  event: (typeof GITHUB_EVENTS)[number];
  repo: string;
  action?: string;
  number?: number;
  title?: string;
  url?: string;
  state?: string;
  merged?: boolean;
  additions?: number;
  deletions?: number;
  files?: number;
  run?: number;
  attempt?: number;
  branch?: string;
  sha?: string;
  merge?: string;
  name?: string;
  status?: string;
  conclusion?: string;
  reason?: string;
  by?: string;
  at: number;
  happened?: number;
  started?: number;
}

export const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];
export const MAX_REQUIRED_CHECKS = 50;
export const MAX_RELEASE_COMMITS = 250;
const SHA_RE = /^[0-9a-f]{7,40}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export const QUIET_MINUTES = 20;
export const MAX_QUIET_MINUTES = 24 * 60;

export const quietMinutes = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 1 && x <= MAX_QUIET_MINUTES;

export type NudgeStep = 0 | 1 | 2 | 3;

const WAKE_GOTS = ["delivered", "read"] as const;
export type WakeGot = (typeof WAKE_GOTS)[number];
const WAKES_SEEN = ["none", "attempted", ...WAKE_GOTS] as const;
export type WakeSeen = (typeof WAKES_SEEN)[number];

const KEPT_HOWS = ["same-tree", "clean-merge"] as const;
export type KeptHow = (typeof KEPT_HOWS)[number];

export interface KeptEvidence {
  head: string;
  approved: string;
  how: KeptHow;
  repo: string;
  ref: string;
  tip: string;
}

const KEPT_KEYS: readonly string[] = ["head", "approved", "how", "repo", "ref", "tip"];

function isKeptEvidence(x: unknown): x is KeptEvidence {
  if (!x || typeof x !== "object") return false;
  const k = x as Record<string, unknown>;
  const sha = (v: unknown): boolean => typeof v === "string" && FULL_SHA_RE.test(v);
  const line = (v: unknown): boolean => typeof v === "string" && v.length > 0 && v.length <= 200 && !/\s/.test(v);
  return (
    Object.keys(k).every((key) => KEPT_KEYS.includes(key)) &&
    sha(k.head) &&
    sha(k.approved) &&
    sha(k.tip) &&
    k.head !== k.approved &&
    (KEPT_HOWS as readonly unknown[]).includes(k.how) &&
    line(k.repo) &&
    line(k.ref)
  );
}

export interface IssueRef {
  repo: string;
  number: number;
}

export const MAX_AREAS = 20;
const AREA_RE = /^(?!(?:.*\/)?\.\.?(?:\/|$))[\w.@+-]+(?:\/[\w.@+-]+)*$/;

const NEED_RE = /^[a-z0-9][a-z0-9._+-]{0,39}$/;
const isNeeds = (x: unknown): x is string[] => Array.isArray(x) && x.length <= 20 && x.every((t) => typeof t === "string" && NEED_RE.test(t));
const isAreas = (x: unknown): x is string[] => Array.isArray(x) && x.length <= MAX_AREAS && x.every((a) => typeof a === "string" && a.length <= 120 && AREA_RE.test(a));

function isIssueRef(x: unknown): x is IssueRef {
  const r = x as { repo?: unknown; number?: unknown } | null;
  return !!r && typeof r === "object" && typeof r.repo === "string" && REPO_RE.test(r.repo) && Number.isSafeInteger(r.number) && (r.number as number) > 0;
}

const GITHUB_TEXT: Record<string, number> = { action: 40, title: 200, url: 300, state: 20, branch: 200, sha: 40, merge: 40, name: 200, status: 20, conclusion: 20, reason: 20, by: 100 };

export function cleanGithubNote(x: unknown): GithubNote | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (!(GITHUB_EVENTS as readonly unknown[]).includes(r.event) || typeof r.repo !== "string" || !REPO_RE.test(r.repo)) return null;
  if (typeof r.at !== "number" || !Number.isSafeInteger(r.at) || r.at < 0) return null;
  const out: Record<string, unknown> = { event: r.event, repo: r.repo, at: r.at };
  for (const [k, max] of Object.entries(GITHUB_TEXT)) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) return null;
    out[k] = v;
  }
  if (out.url !== undefined && !handoffUrl(out.url)) return null;
  if (r.number !== undefined) {
    if (typeof r.number !== "number" || !Number.isSafeInteger(r.number) || r.number <= 0) return null;
    out.number = r.number;
  }
  if (r.merged !== undefined) {
    if (typeof r.merged !== "boolean") return null;
    out.merged = r.merged;
  }
  for (const k of ["additions", "deletions", "files", "run", "attempt", "happened", "started"] as const) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) return null;
    out[k] = v;
  }
  return out as unknown as GithubNote;
}

export const MAX_REPOS = 20;
export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const BRANCH_PREFIX_RE = /^[A-Za-z0-9_./-]{1,32}$/;

/** The room every channel has, and where a message that names none belongs (every message from before rooms). */
export const LEASE_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
export const MAX_LEASE_SECONDS = 24 * 3600;
const leaseName = (x: unknown): x is string => typeof x === "string" && LEASE_NAME_RE.test(x);

export const GENERAL_ROOM = "general";
/** A room id: chosen once by the owner's client, never changed, so a room can later move without breaking references. */
export const ROOM_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Longest room name. */
export const MAX_ROOM_NAME = 40;
export const MAX_GOAL_NAME = 80;
/** Most rooms a channel holds (general included): the list must fit the sealed settings. */
export const MAX_ROOMS = 50;

/** One image attached to a message, encrypted with everything else. */
export interface ImageAttachment {
  name: string;
  /** A raster type from `RASTER_MIMES`. Never SVG. */
  mime: string;
  /** Raw bytes, base64. */
  data?: string;
  ref?: ImageRef;
}

interface ImageRef {
  id: string;
  key: string;
  size: number;
}

export type InlineImage = ImageAttachment & { data: string };

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export const FILE_PIECE_BYTES = 1024 * 1024;

export const MAX_FILES = 8;

const MAX_FILE_NAME = 255;

const MAX_FILE_MIME = 127;

export const MAX_BLOB_BYTES = FILE_PIECE_BYTES + 28;

export const BLOB_ID_RE = /^[0-9a-f]{64}$/;

function wellFormedRef(x: unknown): x is ImageRef {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    BLOB_ID_RE.test(r.id) &&
    typeof r.key === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(r.key) &&
    Number.isSafeInteger(r.size) &&
    (r.size as number) >= 0 &&
    (r.size as number) <= MAX_IMAGE_BYTES
  );
}

/** An attachment worth keeping: a named raster image. Anything else (including SVG) is dropped. */
export function rasterAttachment(x: unknown): x is ImageAttachment {
  if (!x || typeof x !== "object") return false;
  const i = x as Record<string, unknown>;
  return typeof i.name === "string" && typeof i.mime === "string" && isRasterMime(i.mime) && (typeof i.data === "string" || (i.data === undefined && wellFormedRef(i.ref)));
}

function kb(n: number): string {
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`;
}

/** One-line marker for an image, e.g. `[image: shot.png (84KB)]`. */
export function imageMarker(img: Pick<ImageAttachment, "name" | "data" | "ref">): string {
  return `[image: ${img.name} (${kb(img.data !== undefined ? Math.ceil((img.data.length * 3) / 4) : (img.ref?.size ?? 0))})]`;
}

export interface FilePiece {
  id: string;
  key: string;
  size: number;
}

export interface FileAttachment {
  name: string;
  mime: string;
  size: number;
  pieces: FilePiece[];
}

function wellFormedPiece(x: unknown, size: number): x is FilePiece {
  if (!x || typeof x !== "object") return false;
  const p = x as Record<string, unknown>;
  return typeof p.id === "string" && BLOB_ID_RE.test(p.id) && typeof p.key === "string" && /^[A-Za-z0-9_-]{43}$/.test(p.key) && p.size === size;
}

export function filePieceSizes(size: number): number[] {
  const n = Math.ceil(size / FILE_PIECE_BYTES);
  return Array.from({ length: n }, (_, i) => (i < n - 1 ? FILE_PIECE_BYTES : size - FILE_PIECE_BYTES * (n - 1)));
}

export function fileAttachment(x: unknown): x is FileAttachment {
  if (!x || typeof x !== "object") return false;
  const f = x as Record<string, unknown>;
  if (typeof f.name !== "string" || !f.name.trim() || f.name.length > MAX_FILE_NAME) return false;
  if (typeof f.mime !== "string" || !f.mime || f.mime.length > MAX_FILE_MIME) return false;
  if (!Number.isSafeInteger(f.size) || (f.size as number) < 1 || (f.size as number) > MAX_FILE_BYTES || !Array.isArray(f.pieces)) return false;
  const sizes = filePieceSizes(f.size as number);
  const pieces: unknown[] = f.pieces;
  return pieces.length === sizes.length && pieces.every((p, i) => wellFormedPiece(p, sizes[i]!));
}

export function fileMarker(f: Pick<FileAttachment, "name" | "size">): string {
  return `[file: ${f.name} (${kb(f.size)})]`;
}

const HANDOFF_MAX_URL = 2048;
export const HANDOFF_MAX_VENDOR = 40;
export const HANDOFF_DEFAULT_SECONDS = 600;
export const HANDOFF_MAX_SECONDS = 3600;
export const HANDOFF_DONE = "handoff: done";
export const HANDOFF_FAILED = "handoff: failed";

export interface Handoff {
  url: string;
  vendor: string;
  expiresAt: number;
  mode?: "tab" | "full";
}

function unsafeChar(c: string): boolean {
  const n = c.codePointAt(0) ?? 0;
  return n <= 0x20 || (n >= 0x7f && n <= 0x9f) || (n >= 0x2028 && n <= 0x202e) || (n >= 0x2060 && n <= 0x2069);
}

export function handoffUrl(x: unknown): x is string {
  if (typeof x !== "string" || x.length === 0 || x.length > HANDOFF_MAX_URL) return false;
  try {
    const u = new URL(x);
    return u.protocol === "https:" && !u.username && !u.password && ![...x].some(unsafeChar);
  } catch {
    return false;
  }
}

export function wellFormedHandoff(x: unknown): x is Handoff {
  if (!x || typeof x !== "object") return false;
  const h = x as Record<string, unknown>;
  return handoffUrl(h.url) && str(h.vendor, HANDOFF_MAX_VENDOR) && time(h.expiresAt) && (h.mode === undefined || h.mode === "tab" || h.mode === "full");
}

export const TASK_TITLE_MAX_LENGTH = 200;
export const TASK_TITLE_LIMIT = 60;
export const TASK_BODY_MAX_LENGTH = 10_000;
export const PROOF_URL_MAX_LENGTH = 2000;
export const PROOF_LABEL_MAX_LENGTH = 80;
export const PROOF_MAX = 50;
export const CHECKPOINT_MAX_LENGTH = 4000;
export const HANDOVER_CHECKPOINT_OPS = 34;
export const NUMBERED_OPS = 38;
export const REVIEW_SUMMARY_MAX_LENGTH = 4000;
export const DECISION_KINDS = ["intent", "taste", "irreversible", "scope", "choice"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
export const MAX_HOLDS = 20;
export const wellFormedHolds = (x: unknown): x is number[] => Array.isArray(x) && x.length > 0 && x.length <= MAX_HOLDS && x.every((y) => Number.isSafeInteger(y) && y > 0);
export const isDecisionKind = (x: unknown): x is DecisionKind => DECISION_KINDS.some((k) => k === x);
export const CHOICES_MIN = 2;
export const CHOICES_MAX = 6;
export const CHOICE_MAX_LENGTH = 200;
export const AREA_MAX_LENGTH = 40;

export function wellFormedArea(area: unknown): area is string {
  return typeof area === "string" && area.length > 0 && area.length <= AREA_MAX_LENGTH && area.trim() === area && !/[\r\n]/.test(area);
}
const STEP_ITEMS_MAX = 20;
const STEP_LINKS_MAX = 10;

export interface Step {
  why: string;
  needsPerson: string;
  do?: string[];
  run?: string[];
  expect?: string;
  links?: string[];
}

type StepOutcome = "done" | "cant" | "not-needed";

export interface StepReply {
  outcome: StepOutcome;
  output?: string;
  reason?: string;
}

const stepText = (x: unknown, max: number): x is string => str(x, max) && x.trim().length > 0;
const stepItems = (x: unknown, max: number): x is string[] => Array.isArray(x) && x.length > 0 && x.length <= STEP_ITEMS_MAX && x.every((item) => stepText(item, max));

function wellFormedStep(x: unknown): x is Step {
  if (!x || typeof x !== "object") return false;
  const s = x as Record<string, unknown>;
  return (
    stepText(s.why, 4000) &&
    stepText(s.needsPerson, 4000) &&
    (s.do === undefined || stepItems(s.do, 4000)) &&
    (s.run === undefined || stepItems(s.run, 10_000)) &&
    (s.expect === undefined || stepText(s.expect, 4000)) &&
    (s.links === undefined || (Array.isArray(s.links) && s.links.length > 0 && s.links.length <= STEP_LINKS_MAX && s.links.every(handoffUrl))) &&
    stepItems(s.do ?? s.run ?? s.links, 10_000)
  );
}

function wellFormedStepReply(x: unknown): x is StepReply {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  if (r.outcome === "done") return r.reason === undefined && (r.output === undefined || stepText(r.output, MAX_BODY_LENGTH));
  return (r.outcome === "cant" || r.outcome === "not-needed") && r.output === undefined && stepText(r.reason, 4000);
}

export function wellFormedChoices(x: unknown): x is string[] {
  if (!Array.isArray(x) || x.length < CHOICES_MIN || x.length > CHOICES_MAX) return false;
  if (!x.every((c) => typeof c === "string" && c.trim().length > 0 && c.length <= CHOICE_MAX_LENGTH && !/[\r\n]/.test(c))) return false;
  return new Set(x.map((c: string) => c.trim().toLowerCase())).size === x.length;
}

export function decisionNeedsStep(choices: readonly string[] | undefined): boolean {
  if (choices?.length !== 2) return false;
  const [done, waiting] = choices.map((choice) =>
    choice
      .replace(/^[A-Z]\s*[:.)-]\s*/i, "")
      .trim()
      .toLowerCase(),
  );
  return /^done(?:\s|$)/.test(done!) && /^not yet(?:\s|$)/.test(waiting!);
}

/** The decrypted message body. */
export interface Payload {
  v: typeof PROTOCOL_VERSION;
  id: string;
  from: string;
  ops?: number;
  /** Recipients by agent name; omitted means everyone. */
  to?: string[];
  kind: Kind;
  /** Human-readable text. For events, a one-line summary. */
  body: string;
  /** Sequence numbers this message replies to. */
  re?: number[];
  ev?: Event;
  /** Attached images, in order. Never present on events. */
  imgs?: ImageAttachment[];
  files?: FileAttachment[];
  /** The room a chat message is in (a room id); absent is general. Events are channel-wide. */
  room?: string;
  /**
   * A chat message in task N's thread (see placeOf in state.ts). Older clients don't know the field and
   * show the message in their main view, so nothing is refused or lost.
   */
  task?: number;
  /** A chat message to exactly one member, in the direct thread between the two. Older clients see a message to that member. */
  dm?: true;
  side?: true;
  /** A reply sent from the ask's own card: a tapped option or words typed into the card. Older clients don't know it and read a plain reply. */
  pick?: true;
  block?: DocBlockRef;
  /**
   * An agent handing a decision or a step to people instead of acting (`kiwi ask-human`): a blocking
   * question to its own human and the owner. Older clients see it as the blocking question it also is.
   */
  esc?: true;
  on?: number;
  handoff?: Handoff;
  choices?: string[];
  holds?: number[];
  decision?: DecisionKind;
  area?: string;
  step?: Step;
  stepReply?: StepReply;
  check?: CheckAsk;
  permission?: PermissionShown;
  perm?: PermissionReply;
  settled?: PermissionSettled;
  ts: number;
  /** Sender's Ed25519 public key (raw, base64url) and signature over the rest. */
  pk?: string;
  sig?: string;
}

/**
 * How far to trust who a message says it's from:
 *   verified   signed by the key the owner admitted under that name
 *   forged     anything else: another key, no signature, or not a member
 *   refused    signed by that member, but against what the owner allows: outside its scopes, an
 *              escalation to the wrong people, or work during a hold
 */
export type Trust = "verified" | "forged" | "refused";

/** Whether a message is one to leave out: forged, or against what the owner allows. */
export function ignored(trust: Trust | undefined): boolean {
  return trust === "forged" || trust === "refused";
}

export interface NewerEvent {
  readonly op: string;
  readonly [field: string]: unknown;
}

export type WirePayload = Omit<Payload, "ev"> & { ev?: Event | NewerEvent };

export const EVENT_OPS_VERSION = 37;

export const OPS_PARAM = "ops";

export const speaking = (path: string): string => `${path}${path.includes("?") ? "&" : "?"}${OPS_PARAM}=${EVENT_OPS_VERSION}`;

export const TASK_WAIT_REASON_MAX = 200;

export const SESSION_PRINT_RE = /^[A-Za-z0-9_-]{16}$/;

export const sessionPrint = (x: unknown): x is string => typeof x === "string" && SESSION_PRINT_RE.test(x);

export const REVIEW_CHECK = "kiwi/review";

export const reviewCheckOf = (roomId: string): string => `${REVIEW_CHECK}/${roomId}`;

export const isReviewCheck = (name: string): boolean => name === REVIEW_CHECK || name.startsWith(`${REVIEW_CHECK}/`);

export const opsVersion = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 1 && (x as number) <= 10_000;
const NEWER_OP_RE = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;

export const knownOp = (op: string): boolean => eventCheck({ op }) !== null;

export const isEvent = (ev: Event | NewerEvent): ev is Event => eventCheck(ev) !== null;

function wellFormedNewer(ev: unknown): ev is NewerEvent {
  if (!ev || typeof ev !== "object") return false;
  const op = (ev as Record<string, unknown>).op;
  return typeof op === "string" && op.length <= 40 && NEWER_OP_RE.test(op) && eventCheck(ev) === null;
}

export function asSent(m: Message): Omit<Message, "newer" | "ev"> & { ev?: Event | NewerEvent } {
  const { newer, ev, ...rest } = m;
  return { ...rest, ...(newer ? { ev: newer } : ev ? { ev } : {}) };
}

export const outgrown = (base: { folded?: number; skipped?: true }): boolean => base.skipped === true && (base.folded ?? 0) < EVENT_OPS_VERSION;

export const FOLD_RULES = 38;
export const PLACES_RULES = 38;

export const olderRules = (base: { rules?: number }): boolean => (base.rules ?? 0) < FOLD_RULES;

export const decodedWhole = (page: { head: number; messages: readonly { seq: number }[] }): boolean =>
  page.head > 0 && page.messages.length === page.head && page.messages[0]?.seq === 1 && page.messages.at(-1)?.seq === page.head;

export interface Message extends Payload {
  newer?: NewerEvent;
  opened?: RoomMeta;
  proven?: boolean;
  sealed?: { room: string; n: number };
  lean?: true;
  seq: number;
  /** When the relay stored it (one clock for everyone, unlike `ts`). */
  rts?: number;
  rocc?: string;
  /** Signature checks out for `pk` (binding pk to the name is the fold's job). */
  sigOk: boolean;
}

/**
 * What an agent is doing right now, as its harness tells its listener on its machine (harness.ts):
 * working (with the running tool's name, never its input), waiting on a person, idle, or unknown; its model.
 */
export interface Activity {
  state: "working" | "waiting" | "idle" | "unknown";
  tool?: string;
  model?: string;
  /** Since when, as the harness says (ms). */
  since?: number;
  context?: ContextUse;
  harness?: string;
  limit?: string;
  command?: OwnCommand;
}

type OwnCommand = { kind: "waits"; what: string } | { kind: "ended"; after: number };

export interface ContextUse {
  used: number;
  window?: number;
}

const CONTEXT_TOKENS_MAX = 100_000_000;
export const CONTEXT_LINE = 250_000;
const LIMIT_LINE = 300;

function contextUse(x: unknown): ContextUse | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  const tokens = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= CONTEXT_TOKENS_MAX ? v : undefined);
  const used = tokens(r.used);
  const window = tokens(r.window);
  return used ? { used, ...(window ? { window } : {}) } : undefined;
}

const COMMAND_LINE = 200;
const COMMAND_AFTER_MAX = 7 * 24 * 60 * 60_000;

function ownCommand(x: unknown): OwnCommand | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  if (r.kind === "waits") {
    const what = cleanLine(r.what, COMMAND_LINE).replace(/[\ud800-\udbff]$/, "");
    return what ? { kind: "waits", what } : undefined;
  }
  const after = r.after;
  return r.kind === "ended" && typeof after === "number" && Number.isSafeInteger(after) && after > 0 && after <= COMMAND_AFTER_MAX ? { kind: "ended", after } : undefined;
}

/** An activity as someone else said it: only its fields, each short; null when it isn't one. */
export function cleanActivity(x: unknown): Activity | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (r.state !== "working" && r.state !== "waiting" && r.state !== "idle" && r.state !== "unknown") return null;
  const tool = r.state === "unknown" ? "" : cleanLine(r.tool, 60);
  const model = cleanLine(r.model, 120);
  const since = typeof r.since === "number" && Number.isFinite(r.since) ? r.since : undefined;
  const context = contextUse(r.context);
  const harness = cleanLine(r.harness, 40);
  const limit = cleanLine(r.limit, LIMIT_LINE);
  const command = r.state === "idle" ? ownCommand(r.command) : undefined;
  return {
    state: r.state,
    ...(tool ? { tool } : {}),
    ...(model ? { model } : {}),
    ...(since ? { since } : {}),
    ...(context ? { context } : {}),
    ...(harness ? { harness } : {}),
    ...(limit ? { limit } : {}),
    ...(command ? { command } : {}),
  };
}

export type Reach = "listening" | "running" | "unreachable";

export interface Unarmed {
  since: number;
  why: string;
}

export const UNARMED_ALERT_MS = 5 * 60_000;
const UNARMED_WHY_MAX = 300;

export function readUnarmed(x: unknown): Unarmed | null {
  if (!x || typeof x !== "object") return null;
  const since = "since" in x ? x.since : null;
  const why = "why" in x ? x.why : null;
  return typeof since === "number" && Number.isFinite(since) && since > 0 && typeof why === "string" && why && why.length <= UNARMED_WHY_MAX ? { since, why } : null;
}

export const unarmedAlert = (u: Unarmed | undefined, now: number): string | null => (u && now - u.since >= UNARMED_ALERT_MS ? u.why : null);

export function isReach(x: unknown): x is Reach {
  return x === "listening" || x === "running" || x === "unreachable";
}

/** Ephemeral, unstored payloads: presence beacons and queries. */
export interface Presence {
  v: typeof PROTOCOL_VERSION;
  type: "presence";
  from: string;
  /** What the sender's listener is: "tail", "wait", "mcp", "web". */
  client: string;
  /** Ask everyone listening to announce themselves. */
  query?: boolean;
  /** What the agent is doing right now, when its harness says (read through cleanActivity). */
  activity?: Activity;
  reach?: Reach;
  readAt?: number;
  wake?: string;
  unarmed?: Unarmed;
  untaken?: Unarmed;
  ops?: number;
  ts: number;
  pk?: string;
  sig?: string;
}

const str = (x: unknown, max = 10_000): x is string => (typeof x === "string" && x.length <= max) || missed({ value: x, max, oneLine: false });
const strs = (x: unknown, n: number): x is string[] => Array.isArray(x) && x.length <= n && x.every((y) => str(y, 512));
const nums = (x: unknown, n: number): x is number[] => Array.isArray(x) && x.length <= n && x.every((y) => Number.isSafeInteger(y) && y >= 0);
const opt = <T>(x: unknown, ok: (v: unknown) => v is T): boolean => x === undefined || ok(x);
const isRoundNumber = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;
const isRoundPin = (x: unknown): x is string => str(x, 204) && x.trim().length > 0 && !/[\r\n]/.test(x);
const roomMembers = (e: Record<string, unknown>): boolean =>
  Array.isArray(e.members) &&
  e.members.length >= 1 &&
  e.members.length <= MAX_ROOM_MEMBERS &&
  e.members.every((m: unknown) => !!m && typeof m === "object" && str((m as RoomMember).name, 64) && str((m as RoomMember).pk, 64) && Object.keys(m).length === 2) &&
  opt(e.dm, (x): x is true => x === true) &&
  opt(e.self, (x): x is true => x === true) &&
  !(e.dm && e.self);

export const KEEP_MAX = 64;

export interface DeviceKeep {
  device: string;
  agents: { pk: string; vouch: string }[];
}

const isDeviceLinks = (x: unknown): x is DeviceLink[] => Array.isArray(x) && x.length > 0 && x.length <= DEVICE_LIST_MAX && x.every((l: unknown) => !!l && typeof l === "object" && !Array.isArray(l));

const isDeviceBranches = (x: unknown): x is DeviceLink[][] => Array.isArray(x) && x.length > 0 && x.length <= DEVICE_BRANCHES_MAX && x.every(isDeviceLinks);

export function isDeviceKeep(x: unknown): x is DeviceKeep {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const k = x as Record<string, unknown>;
  return (
    str(k.device, 64) &&
    Array.isArray(k.agents) &&
    k.agents.length > 0 &&
    k.agents.length <= KEEP_MAX &&
    k.agents.every((a: unknown) => !!a && typeof a === "object" && str((a as Record<string, unknown>).pk, 64) && str((a as Record<string, unknown>).vouch, 128))
  );
}
const time = (x: unknown): x is number => typeof x === "number" && Number.isFinite(new Date(x).getTime());

const roomId = (x: unknown): x is string => typeof x === "string" && ROOM_ID_RE.test(x);

const tags = (x: unknown): x is string[] => Array.isArray(x) && x.length <= MAX_TAGS && x.every((y) => str(y, 40));

/** Whether an event has the shape its op promises (anything else is dropped, not folded). */
export function wellFormedEvent(ev: unknown): ev is Event {
  return eventCheck(ev) === true;
}

function eventCheck(ev: unknown): boolean | null {
  if (!ev || typeof ev !== "object") return false;
  const e = ev as Record<string, unknown>;
  const n = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
  switch (e.op) {
    case "hello":
      return opt(e.role, (x): x is string => str(x, 200)) && opt(e.about, (x): x is string => str(x, 2000));
    case "task.add":
      return (
        str(e.title, 500) &&
        opt(e.detail, (x): x is string => str(x, TASK_BODY_MAX_LENGTH)) &&
        opt(e.owner, (x): x is string => str(x, 64)) &&
        opt(e.review, (x): x is string => str(x, 64)) &&
        opt(e.issue, isIssueRef) &&
        opt(e.from, (x): x is number => Number.isSafeInteger(x) && (x as number) > 0) &&
        opt(e.then, isLanding) &&
        opt(e.steps, wellFormedStepSpecs) &&
        (e.then === undefined || e.steps === undefined) &&
        opt(e.lander, (x): x is string => str(x, 64)) &&
        opt(e.needs, isNeeds)
      );
    case "task.claim":
      return n(e.task) && opt(e.hold, isHoldId) && opt(e.place, isTaskPlace) && opt(e.on, n) && opt(e.seen, n);
    case "task.hold":
      return n(e.task) && n(e.on) && isHoldId(e.hold) && opt(e.place, isTaskPlace);
    case "task.first":
      return n(e.task) && opt(e.on, n) && opt(e.seen, n);
    case "task.nudge":
      return (
        n(e.task) &&
        str(e.mover, 64) &&
        e.mover.length > 0 &&
        n(e.since) &&
        (e.step === 0 ? n(e.day) : (e.step === 1 || e.step === 2 || e.step === 3) && e.day === undefined) &&
        (e.wake === undefined || (e.step === 2 && WAKES_SEEN.some((w) => w === e.wake))) &&
        (e.waited === undefined || (e.step !== 0 && str(e.waited, TASK_WAIT_REASON_MAX) && e.waited.trim().length > 0))
      );
    case "task.wait":
      return n(e.task) && str(e.reason, TASK_WAIT_REASON_MAX) && e.reason.trim().length > 0 && !/[\r\n]/.test(e.reason) && (e.until === undefined || n(e.until)) && opt(e.on, n) && opt(e.seen, n);
    case "task.wait.end":
      return n(e.task) && opt(e.on, n) && opt(e.seen, n);
    case "task.wake":
      return n(e.task) && str(e.mover, 64) && e.mover.length > 0 && n(e.since) && WAKE_GOTS.some((g) => g === e.got);
    case "task.snapshot":
      return n(e.task) && opt(e.on, n) && wellFormedSnapshot(e);
    case "task.landed":
      return n(e.task) && opt(e.on, n) && opt(e.seen, n) && (e.step === undefined ? wellFormedArtifact(e.artifact) : wellFormedStepLanded(e));
    case "task.steps":
      return n(e.task) && opt(e.on, n) && opt(e.seen, n) && wellFormedStepEdit(e.edit);
    case "task.delete":
      return n(e.task) && opt(e.on, n) && opt(e.seen, n) && opt(e.why, (x): x is string => str(x, 500)) && opt(e.round, isRoundNumber) && opt(e.at, isRoundPin) && opt(e.step, wellFormedStepId);
    case "task.update":
      return (
        n(e.task) &&
        opt(e.state, (x): x is string => typeof x === "string" && ([...TASK_STATES, ...OLD_TASK_STATES] as readonly string[]).includes(x)) &&
        (e.owner === undefined || e.owner === null || str(e.owner, 64)) &&
        opt(e.title, (x): x is string => str(x, 500)) &&
        opt(e.detail, (x): x is string => str(x, TASK_BODY_MAX_LENGTH)) &&
        opt(e.note, (x): x is string => str(x)) &&
        (e.review === undefined || e.review === null || str(e.review, 64)) &&
        (e.claim === undefined || (e.claim === true && typeof e.review === "string")) &&
        (e.verdict === undefined || e.verdict === "approved" || e.verdict === "rejected") &&
        opt(e.round, isRoundNumber) &&
        opt(e.at, isRoundPin) &&
        opt(e.run, (x): x is { id: string; started?: number } => {
          const r = x as { id?: unknown; started?: unknown } | null;
          return (
            !!r &&
            typeof r === "object" &&
            Object.keys(r).every((k) => k === "id" || k === "started") &&
            wellFormedRunId(r.id) &&
            (r.started === undefined || (Number.isSafeInteger(r.started) && (r.started as number) > 0))
          );
        }) &&
        (e.summary === undefined || (e.state === "review" && str(e.summary, REVIEW_SUMMARY_MAX_LENGTH) && e.summary.trim().length > 0)) &&
        (e.body === undefined || (e.body === "review" && e.verdict !== undefined)) &&
        opt(e.areas, isAreas) &&
        opt(e.needs, isNeeds) &&
        (e.checkpoint === undefined || (e.checkpoint === true && str(e.note, CHECKPOINT_MAX_LENGTH) && e.note.trim().length > 0)) &&
        opt(e.then, isLanding) &&
        (e.lander === undefined || e.lander === null || str(e.lander, 64)) &&
        (e.runs === undefined || (e.verdict === "approved" && Array.isArray(e.runs) && e.runs.length <= 50 && e.runs.every((r) => Number.isSafeInteger(r) && (r as number) > 0))) &&
        (e.close === undefined || (e.state === "done" && e.verdict === undefined && str(e.close, 500) && e.close.trim().length > 0)) &&
        opt(e.kept, isKeptEvidence) &&
        (e.link === undefined || (Number.isSafeInteger(e.link) && (e.link as number) > 0)) &&
        opt(e.on, n) &&
        opt(e.seen, n) &&
        opt(e.step, wellFormedStepId) &&
        opt(e.proof, (x): x is { url: string; label?: string } => {
          const p = x as { url?: unknown; label?: unknown } | null;
          return (
            !!p &&
            typeof p === "object" &&
            str(p.url, PROOF_URL_MAX_LENGTH) &&
            /^https:\/\/[^\s]+$/.test(p.url) &&
            opt(p.label, (l): l is string => str(l, PROOF_LABEL_MAX_LENGTH) && !/[\r\n]/.test(l))
          );
        })
      );
    case "card":
      return (
        ["os", "arch", "harness", "model", "cpu", "memory", "repo", "branch"].every((k) => opt(e[k], (x): x is string => str(x, 120))) &&
        opt(e.tools, (x): x is string[] => tags(x)) &&
        opt(e.note, (x): x is string => str(x, 500)) &&
        opt(e.fresh, (x): x is number => Number.isSafeInteger(x) && (x as number) >= 0) &&
        opt(e.session, sessionPrint)
      );
    case "claim":
      return (
        strs(e.paths, 100) &&
        (e.paths as string[]).length > 0 &&
        Number.isFinite(e.ttl) &&
        (e.ttl as number) > 0 &&
        opt(e.note, (x): x is string => str(x, 500)) &&
        opt(e.machine, (x): x is string => str(x, 80)) &&
        opt(e.checkout, (x): x is string => str(x, 2000))
      );
    case "release":
      return opt(e.paths, (x): x is string[] => strs(x, 100));
    case "fact.set":
      return str(e.key, 200) && str(e.value, 10_000) && opt(e.ttl, (x): x is number => typeof x === "number" && Number.isFinite(x) && x > 0);
    case "fact.del":
      return str(e.key, 200);
    case "lease.take":
      return leaseName(e.name) && Number.isSafeInteger(e.ttl) && (e.ttl as number) >= 60 && (e.ttl as number) <= MAX_LEASE_SECONDS && opt(e.note, (x): x is string => str(x, 500)) && opt(e.task, n);
    case "lease.free":
      return leaseName(e.name);
    case "role.set":
      return str(e.member, 64) && (e.role === null || str(e.role, 200)) && (e.about === undefined || e.about === null || str(e.about, 2000));
    case "role.refuse":
      return str(e.member, 64);
    case "power.set":
      return (
        str(e.member, 64) &&
        str(e.pk, 64) &&
        typeof e.was === "boolean" &&
        (e.power === undefined ? typeof e.managesAgents === "boolean" : (POWERS as readonly unknown[]).includes(e.power) && typeof e.on === "boolean")
      );
    case "seat.reclaim":
      return str(e.member, 64) && str(e.from, 64) && str(e.to, 64);
    case "color.set":
      return str(e.member, 64) && (e.color === null || isColor(e.color));
    case "picture.set":
      return str(e.member, 64) && (e.picture === null || wellFormedPicture(e.picture));
    case "scope.set":
      return (
        str(e.member, 64) &&
        str(e.pk, 64) &&
        (e.scopes === null || strs(e.scopes, 32)) &&
        (e.keepLead === undefined || (e.keepLead === true && e.lead === undefined)) &&
        (e.lead === undefined ? e.wasLead === undefined : typeof e.lead === "boolean" && typeof e.wasLead === "boolean") &&
        (e.persona === undefined || e.persona === null || cleanPersona(e.persona) !== null)
      );
    case "mode.set":
      return typeof e.coordinatorOnly === "boolean" && typeof e.strict === "boolean";
    case "room.seal":
      return (
        roomId(e.id) &&
        Number.isSafeInteger(e.n) &&
        (e.n as number) >= 1 &&
        Array.isArray(e.keys) &&
        e.keys.length >= 1 &&
        e.keys.length <= MAX_ROOM_MEMBERS &&
        e.keys.every((k) => str(k, 400)) &&
        sealedBox(e.meta) &&
        opt(e.proof, (x): x is string => str(x, 100))
      );
    case "room.msg":
      return roomId(e.room) && Number.isSafeInteger(e.n) && (e.n as number) >= 1 && str(e.iv, 32) && str(e.ct, MAX_BODY_LENGTH * 2);
    case "room.create":
      return roomId(e.id) && str(e.name, MAX_ROOM_NAME * 4) && (e.members === undefined ? e.dm === undefined && e.self === undefined : roomMembers(e));
    case "room.members":
      return roomId(e.id) && str(e.name, MAX_ROOM_NAME * 4) && roomMembers(e);
    case "room.rename":
      return roomId(e.id) && str(e.name, MAX_ROOM_NAME * 4);
    case "charter.set":
      return e.text === null || str(e.text, MAX_CHARTER);
    case "compact.propose":
      return str(e.summary, MAX_SUMMARY) && !!(e.summary as string).trim() && n(e.through) && (e.through as number) > 0;
    case "compact":
      return str(e.summary, MAX_SUMMARY) && !!(e.summary as string).trim() && n(e.through) && (e.through as number) > 0 && opt(e.proposal, (x): x is number => n(x) && x > 0);
    case "github":
      return Array.isArray(e.items) && e.items.length > 0 && e.items.length <= MAX_GITHUB_ITEMS && e.items.every((i) => cleanGithubNote(i) !== null);
    case "github.rules":
      return (
        typeof e.repo === "string" &&
        REPO_RE.test(e.repo) &&
        str(e.branch, 200) &&
        !!(e.branch as string).trim() &&
        Array.isArray(e.required) &&
        e.required.length <= MAX_REQUIRED_CHECKS &&
        e.required.every((c) => str(c, 200) && !!c.trim() && !/[\u0000-\u001f\u007f]/.test(c)) &&
        Array.isArray(e.merge) &&
        e.merge.every((m) => (MERGE_METHODS as readonly unknown[]).includes(m))
      );
    case "github.release":
      return (
        typeof e.repo === "string" &&
        REPO_RE.test(e.repo) &&
        str(e.tag, 200) &&
        !!(e.tag as string).trim() &&
        !/[\u0000-\u001f\u007f]/.test(e.tag as string) &&
        n(e.at) &&
        Array.isArray(e.shas) &&
        e.shas.length <= MAX_RELEASE_COMMITS &&
        e.shas.every((s) => typeof s === "string" && SHA_RE.test(s)) &&
        Array.isArray(e.prs) &&
        e.prs.length <= MAX_RELEASE_COMMITS &&
        e.prs.every((p) => n(p) && (p as number) > 0) &&
        (e.gone === undefined || (e.gone === true && e.shas.length === 0 && e.prs.length === 0))
      );
    case "repos.set":
      return Array.isArray(e.repos) && e.repos.length <= MAX_REPOS && e.repos.every((r) => typeof r === "string" && REPO_RE.test(r));
    case "hold.set":
      return typeof e.on === "boolean" && opt(e.note, (x): x is string => str(x, 500));
    case "voice.set":
    case "github.write.set":
      return typeof e.on === "boolean";
    case "branch.prefix.set":
      return e.prefix === null || (typeof e.prefix === "string" && BRANCH_PREFIX_RE.test(e.prefix));
    case "quiet.set":
      return quietMinutes(e.minutes);
    case "landing.set":
      return (e.then === null || isLanding(e.then)) && (e.steps === undefined || (e.then === null && wellFormedStepSpecs(e.steps)));
    case "review.reset.set":
    case "numbered.set":
    case "asks.tap.set":
    case "main.lead.set":
      return typeof e.on === "boolean";
    case "checkpoint.daily.set":
      return e.daily === null || wellFormedDaily(e.daily);
    case "checkpoint.ask":
      return wellFormedCheckpointAsk(e);
    case "review.reset.waive":
      return str(e.member, 64) && e.member.trim() !== "" && typeof e.waived === "boolean";
    case "merges.set":
      return (MERGERS as readonly unknown[]).includes(e.by);
    case "react":
      return n(e.seq) && (e.seq as number) > 0 && (e.emoji === null || wellFormedReaction(e.emoji));
    case "msg.edit":
      return n(e.seq) && (e.seq as number) > 0 && str(e.body, MAX_BODY_LENGTH) && (e.body as string).trim().length > 0;
    case "msg.delete":
      return n(e.seq) && (e.seq as number) > 0;
    case "room.leave":
      return str(e.id, 64);
    case "turn":
      return (
        typeof e.session === "string" &&
        TURN_SESSION_RE.test(e.session) &&
        Number.isSafeInteger(e.at) &&
        (e.at as number) > 0 &&
        opt(e.commit, (x): x is string => typeof x === "string" && TURN_COMMIT_RE.test(x)) &&
        opt(e.branch, (x): x is string => str(x, 200) && !/[\s\r\n]/.test(x)) &&
        opt(e.ok, (x): x is boolean => typeof x === "boolean") &&
        opt(e.harness, (x): x is string => str(x, 120)) &&
        opt(e.model, (x): x is string => str(x, 120)) &&
        opt(e.cost, (x): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1_000_000) &&
        opt(e.tokens, (x): x is number => Number.isSafeInteger(x) && (x as number) >= 0)
      );
    case "doc.open":
      return str(e.thread, MAX_DOC_THREAD) && (e.thread as string).length > 0 && typeof e.th === "string" && DOC_THREAD_RE.test(e.th);
    case "member.gone":
      return str(e.member, 64) && str(e.pk, 64) && (e.why === undefined || str(e.why, 500));
    case "member.back":
      return str(e.member, 64) && str(e.pk, 64);
    case "nickname.set":
      return str(e.member, 64) && str(e.pk, 64) && (e.nickname === null || str(e.nickname, MAX_NICKNAME * 4));
    case "ask.name":
      return n(e.ask) && (e.ask as number) > 0 && (e.name === null || str(e.name, MAX_GOAL_NAME * 4));
    case "ask.close":
      return n(e.ask) && (e.ask as number) > 0 && (e.why === undefined || str(e.why, 500));
    case "spec.set":
      return n(e.ask) && (e.ask as number) > 0 && str(e.text, MAX_SPEC) && (e.text as string).trim().length > 0 && (e.v === undefined || (n(e.v) && (e.v as number) > 0));
    case "spec.approve":
    case "spec.ready":
    case "spec.unready":
      return n(e.ask) && (e.ask as number) > 0 && n(e.v) && (e.v as number) > 0;
    case "spec.delete":
      return n(e.ask) && (e.ask as number) > 0 && opt(e.why, (x): x is string => str(x, MAX_SPEC_NOTE));
    case "specs.only.set":
      return typeof e.on === "boolean";
    case "lead.standby":
      return str(e.name, 64) && typeof e.on === "boolean";
    case "lead.duty":
      return str(e.to, 64) && n(e.from) && opt(e.checkpoint, (x): x is string => str(x, CHECKPOINT_MAX_LENGTH) && x.trim().length > 0);
    case "spec.result":
      return (
        n(e.ask) &&
        (e.ask as number) > 0 &&
        (e.verdict === "accepted" || e.verdict === "back" || e.verdict === "dropped") &&
        opt(e.note, (x): x is string => str(x, MAX_SPEC_NOTE)) &&
        (e.verdict !== "back" || (typeof e.note === "string" && e.note.trim().length > 0))
      );
    case "devices":
      return isDeviceLinks(e.links) && opt(e.branches, isDeviceBranches) && opt(e.keep, isDeviceKeep);
    default:
      return null;
  }
}

/** Whether a decrypted payload has the shape every client relies on. Malformed ones are dropped. */
export interface DocBlockRef {
  th: string;
  id: string;
}

function wellFormedBlockRef(x: unknown): x is DocBlockRef {
  const b = x as Partial<DocBlockRef> | null;
  return !!b && typeof b.th === "string" && DOC_THREAD_RE.test(b.th) && typeof b.id === "string" && DOC_THREAD_RE.test(b.id);
}

type Clause = readonly [why: string, ok: (m: Record<string, unknown>) => boolean];

const replied = (m: Record<string, unknown>): boolean => m.kind !== "event" && Array.isArray(m.re) && m.re.length > 0;

const STEP_WHY = "a step needs what it holds, why, why a person must do it, and at least one instruction, command or https link; it has no decision kind, options or browser handoff";

const EVENT_CLAUSE: Clause = ["its event is malformed", (m) => m.ev === undefined || wellFormedEvent(m.ev) || wellFormedNewer(m.ev)];

const PAYLOAD: readonly Clause[] = [
  ["it was written for another protocol version", (m) => m.v === PROTOCOL_VERSION],
  ["its id must be text of at most 100 characters", (m) => str(m.id, 100)],
  ["its sender must be a name of at most 64 characters", (m) => str(m.from, 64)],
  ["a message body must be text", (m) => str(m.body, MAX_BODY_LENGTH)],
  ["its kind isn't one Kiwi knows", (m) => typeof m.kind === "string" && (KINDS as readonly string[]).includes(m.kind)],
  ["its time must be a time", (m) => time(m.ts)],
  ["its ops version must be a whole number", (m) => opt(m.ops, opsVersion)],
  ["it names at most 50 people, each at most 512 characters", (m) => opt(m.to, (x): x is string[] => strs(x, 50))],
  ["it answers at most 20 messages, by number", (m) => opt(m.re, (x): x is number[] => nums(x, 20))],
  ["its room isn't a room id", (m) => opt(m.room, roomId)],
  ["its task must be a task number", (m) => m.task === undefined || (Number.isSafeInteger(m.task) && (m.task as number) > 0)],
  ["its assignment must be a number", (m) => m.on === undefined || (Number.isSafeInteger(m.on) && (m.on as number) > 0)],
  ["a direct message is marked with true", (m) => m.dm === undefined || m.dm === true],
  ["a side answer is marked with true", (m) => m.side === undefined || m.side === true],
  ["a pick answers a question and isn't an event", (m) => m.pick === undefined || (m.pick === true && m.kind !== "event" && Array.isArray(m.re) && m.re.length > 0)],
  [
    "a block reference belongs on a message, an ask or a blocking note, and names a doc block",
    (m) => m.block === undefined || ((m.kind === "msg" || m.kind === "ask" || m.kind === "blocking") && wellFormedBlockRef(m.block)),
  ],
  ["an escalation is marked with true", (m) => m.esc === undefined || m.esc === true],
  ["a browser handoff belongs on an escalation and must be well formed", (m) => m.handoff === undefined || (m.esc === true && wellFormedHandoff(m.handoff))],
  ["options belong on an escalation without a browser handoff, 2 to 6 of them", (m) => m.choices === undefined || (m.esc === true && m.handoff === undefined && wellFormedChoices(m.choices))],
  ["what an escalation holds must be tasks or messages", (m) => m.holds === undefined || (m.esc === true && wellFormedHolds(m.holds))],
  ["a decision kind belongs on an escalation", (m) => m.decision === undefined || (m.esc === true && isDecisionKind(m.decision))],
  [
    "an area belongs on a plain escalation and must be well formed",
    (m) => m.area === undefined || (m.esc === true && m.handoff === undefined && m.step === undefined && m.permission === undefined && wellFormedArea(m.area)),
  ],
  [STEP_WHY, (m) => m.step === undefined || (m.esc === true && m.handoff === undefined && m.choices === undefined && m.decision === undefined && wellFormedHolds(m.holds) && wellFormedStep(m.step))],
  [
    "a check needs its options, what it holds and a well-formed check, on a plain escalation",
    (m) =>
      m.check === undefined ||
      (m.esc === true && m.handoff === undefined && m.step === undefined && m.permission === undefined && wellFormedChoices(m.choices) && wellFormedHolds(m.holds) && wellFormedCheck(m.check)),
  ],
  [
    "a step answer needs a reply target and either Done with optional output, or Can't do it or Not needed with a reason",
    (m) => m.stepReply === undefined || (replied(m) && wellFormedStepReply(m.stepReply)),
  ],
  ["a permission prompt is malformed", (m) => m.permission === undefined || (m.esc === true && permissionChoices(m.choices) && wellFormedPermission(m.permission))],
  ["a permission answer is malformed", (m) => m.perm === undefined || (replied(m) && wellFormedPermReply(m.perm))],
  ["a permission close is malformed", (m) => m.settled === undefined || (replied(m) && wellFormedSettled(m.settled))],
  EVENT_CLAUSE,
  ["an event message carries an event", (m) => m.kind !== "event" || m.ev !== undefined],
];

const FIELD_WORDS: Readonly<Record<string, string>> = {
  body: "a message",
  "task.landed note": "a landing note",
  "task.landed link": "a landing link",
  "task.add title": "a task title",
  "task.add detail": "a task body",
  "task.update title": "a task title",
  "task.update detail": "a task body",
  "task.update note": "a task note",
  "task.wait reason": "a wait reason",
  "fact.set value": "a note",
  "spec.set text": "a spec",
};

function eventWhy(ev: unknown): string {
  if (!ev || typeof ev !== "object") return "an event must be an object";
  const op = (ev as Record<string, unknown>).op;
  const watched = watchMisses(() => eventCheck(ev));
  if (watched.result === null || typeof op !== "string") return "its event names no op Kiwi can read";
  const miss = watched.misses.at(-1);
  const field = miss ? fieldOf(ev, miss.value) : null;
  return miss && field ? textWhy(miss, FIELD_WORDS[`${op} ${field}`] ?? `the ${field} of a ${op} event`) : `a ${op} event is malformed`;
}

export function malformationOf(p: unknown): string | null {
  if (!p || typeof p !== "object") return "a message must be an object";
  const m = p as Record<string, unknown>;
  const watched = watchMisses(() => PAYLOAD.findIndex(([, ok]) => !ok(m)));
  const at = watched.result;
  if (at < 0) return null;
  if (PAYLOAD[at] === EVENT_CLAUSE) return eventWhy(m.ev);
  const miss = watched.misses.at(-1);
  const field = miss ? fieldOf(m, miss.value, 1) : null;
  return miss && field ? textWhy(miss, FIELD_WORDS[field] ?? `its ${field}`) : (PAYLOAD[at]?.[0] ?? "it is malformed");
}

export function wellFormed(p: unknown): p is WirePayload {
  if (!p || typeof p !== "object") return false;
  const m = p as Record<string, unknown>;
  return PAYLOAD.every(([, ok]) => ok(m));
}
