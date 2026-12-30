// Wire protocol shared by the relay, the CLI and the web app.
//
// The relay only ever sees opaque envelopes: a sequence number, a timestamp,
// and AES-GCM ciphertext. Everything meaningful (sender, recipients, body,
// coordination events, signatures) lives inside the encrypted payload.

import { type CheckArtifact, type CheckAsk } from "./checks.ts";
import { type StepEdit, type StepLanded, type StepSpec } from "./steps.ts";
import { type DeviceLink } from "./devices.ts";
import { type SnapshotFacts } from "./task-snapshot.ts";
import { type TaskPlace } from "./task-place.ts";
import { type Persona } from "./personality.ts";
import { type PermissionReply, type PermissionSettled, type PermissionShown } from "./permission.ts";
import { type RoomMember, type RoomMeta } from "./room-rules.ts";
import { type CheckpointDaily } from "./checkpoint-schedule.ts";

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

/** Most images on one message. */
export const MAX_IMAGES = 8;

/** Largest ephemeral (unstored) frame. */
export const MAX_EPH_LENGTH = 4 * 1024;

export const MAX_DOC_SNAP_LENGTH = 2 * 1024 * 1024;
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
export const KINDS = ["msg", "ask", "blocking", "ack", "status", "done", "event"] as const;
export type Kind = (typeof KINDS)[number];
export const CHAT_KINDS: readonly Kind[] = KINDS.filter((k) => k !== "event");

/**
 * A task is open ("todo" on the wire), being done, waiting on its reviewer, or done. "review" only
 * means something for a task with a reviewer.
 */
export const TASK_STATES = ["todo", "doing", "review", "landing", "done"] as const;
/** States older clients still send: blocked folds to doing, cancelled to done (see state.ts). */
export const OLD_TASK_STATES = ["blocked", "cancelled"] as const;

export type Landing = "merge" | "release:tag" | `release:npm:${string}` | "run" | "none";
export const MERGERS = ["agents", "people"] as const;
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

export const MAX_SPEC = 20_000;

export const MAX_NICKNAME = 40;

export const MAX_SPEC_NOTE = 2000;

const OVERLAY_OPS: ReadonlySet<string> = new Set(["react", "msg.edit", "msg.delete"]);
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

export const cleanLine = (v: unknown, max: number) =>
  typeof v === "string"
    ? v
        .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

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
export const QUIET_MINUTES = 20;
export const MAX_QUIET_MINUTES = 24 * 60;

export const quietMinutes = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 1 && x <= MAX_QUIET_MINUTES;

export type NudgeStep = 0 | 1 | 2 | 3;

export const WAKE_GOTS = ["delivered", "read"] as const;
export type WakeGot = (typeof WAKE_GOTS)[number];
export const WAKES_SEEN = ["none", "attempted", ...WAKE_GOTS] as const;
export type WakeSeen = (typeof WAKES_SEEN)[number];

export const KEPT_HOWS = ["same-tree", "clean-merge"] as const;
export type KeptHow = (typeof KEPT_HOWS)[number];

export interface KeptEvidence {
  head: string;
  approved: string;
  how: KeptHow;
  repo: string;
  ref: string;
  tip: string;
}

export interface IssueRef {
  repo: string;
  number: number;
}

export const MAX_AREAS = 20;
export const MAX_REPOS = 20;
export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const BRANCH_PREFIX_RE = /^[A-Za-z0-9_./-]{1,32}$/;

/** The room every channel has, and where a message that names none belongs (every message from before rooms). */
export const LEASE_NAME_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
export const MAX_LEASE_SECONDS = 24 * 3600;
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

export interface ImageRef {
  id: string;
  key: string;
  size: number;
}

export type InlineImage = ImageAttachment & { data: string };

export const MAX_FILE_BYTES = 25 * 1024 * 1024;

export const FILE_PIECE_BYTES = 1024 * 1024;

export const MAX_FILES = 8;

export const MAX_BLOB_BYTES = FILE_PIECE_BYTES + 28;

export const BLOB_ID_RE = /^[0-9a-f]{64}$/;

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

export function filePieceSizes(size: number): number[] {
  const n = Math.ceil(size / FILE_PIECE_BYTES);
  return Array.from({ length: n }, (_, i) => (i < n - 1 ? FILE_PIECE_BYTES : size - FILE_PIECE_BYTES * (n - 1)));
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
export const isDecisionKind = (x: unknown): x is DecisionKind => DECISION_KINDS.some((k) => k === x);
export const CHOICES_MIN = 2;
export const CHOICES_MAX = 6;
export const CHOICE_MAX_LENGTH = 200;
export const AREA_MAX_LENGTH = 40;

export function wellFormedArea(area: unknown): area is string {
  return typeof area === "string" && area.length > 0 && area.length <= AREA_MAX_LENGTH && area.trim() === area && !/[\r\n]/.test(area);
}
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

export const KEEP_MAX = 64;

export interface DeviceKeep {
  device: string;
  agents: { pk: string; vouch: string }[];
}

export const roomId = (x: unknown): x is string => typeof x === "string" && ROOM_ID_RE.test(x);

/** Whether a decrypted payload has the shape every client relies on. Malformed ones are dropped. */
export interface DocBlockRef {
  th: string;
  id: string;
}
