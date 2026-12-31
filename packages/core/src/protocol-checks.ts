import { MAX_DEPTH } from "./crypto.ts";
import { wellFormedArtifact, wellFormedCheck, wellFormedRunId } from "./checks.ts";
import { fieldOf, missed, textWhy, watchMisses } from "./text-limit.ts";
import { wellFormedStepEdit, wellFormedStepId, wellFormedStepLanded, wellFormedStepSpecs } from "./steps.ts";
import { DEVICE_BRANCHES_MAX, DEVICE_LIST_MAX, type DeviceLink } from "./devices.ts";
import { wellFormedSnapshot } from "./task-snapshot.ts";
import { isHoldId, isTaskPlace } from "./task-place.ts";
import { cleanPersona } from "./personality.ts";
import { permissionChoices, wellFormedPermission, wellFormedPermReply, wellFormedSettled } from "./permission.ts";
import { MAX_ROOM_MEMBERS, type RoomMember } from "./room-rules.ts";
import { parseOccurrence, wellFormedDaily } from "./checkpoint-schedule.ts";
import {
  BLOB_ID_RE,
  BRANCH_PREFIX_RE,
  CHECKPOINT_MAX_LENGTH,
  type Card,
  type ChannelIcon,
  type CheckpointOwed,
  isColor,
  DOC_THREAD_RE,
  type DeviceKeep,
  type DocBlockRef,
  type Event,
  type FileAttachment,
  type FilePiece,
  GITHUB_EVENTS,
  type GithubNote,
  HANDOFF_MAX_VENDOR,
  type Handoff,
  type ImageAttachment,
  type ImageRef,
  type IssueRef,
  KEEP_MAX,
  KEPT_HOWS,
  KINDS,
  type KeptEvidence,
  LEASE_NAME_RE,
  MAX_AREAS,
  MAX_BODY_LENGTH,
  MAX_CHARTER,
  MAX_FILE_BYTES,
  MAX_GITHUB_ITEMS,
  MAX_GOAL_NAME,
  MAX_HOLDS,
  MAX_ICON_BYTES,
  MAX_IMAGE_BYTES,
  MAX_LEASE_SECONDS,
  MAX_NICKNAME,
  MAX_PICTURE_BYTES,
  MAX_RELEASE_COMMITS,
  MAX_REPOS,
  MAX_REQUIRED_CHECKS,
  MAX_ROOM_NAME,
  MAX_SPEC,
  MAX_SPEC_NOTE,
  MAX_SUMMARY,
  MAX_TAGS,
  MERGERS,
  MERGE_METHODS,
  type MemberPicture,
  type Message,
  type NewerEvent,
  OLD_TASK_STATES,
  POWERS,
  PROOF_LABEL_MAX_LENGTH,
  PROOF_URL_MAX_LENGTH,
  PROTOCOL_VERSION,
  REPO_RE,
  REVIEW_SUMMARY_MAX_LENGTH,
  ROBOT_FACES,
  type Step,
  type StepReply,
  TASK_BODY_MAX_LENGTH,
  TASK_STATES,
  TASK_WAIT_REASON_MAX,
  type Unarmed,
  WAKES_SEEN,
  WAKE_GOTS,
  type WirePayload,
  cleanLine,
  filePieceSizes,
  handoffUrl,
  isDecisionKind,
  isLanding,
  isRasterMime,
  opsVersion,
  quietMinutes,
  roomId,
  sessionPrint,
  wellFormedArea,
  wellFormedChoices,
} from "./protocol.ts";

const sealedBox = (x: unknown): boolean =>
  !!x && typeof x === "object" && typeof (x as { iv?: unknown }).iv === "string" && typeof (x as { ct?: unknown }).ct === "string" && (x as { ct: string }).ct.length <= 64_000;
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

const MAX_DOC_THREAD = 200;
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

const TURN_SESSION_RE = /^[\w.:-]{1,128}$/;
const TURN_COMMIT_RE = /^[0-9a-f]{7,64}$/;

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

const SHA_RE = /^[0-9a-f]{7,40}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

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

const leaseName = (x: unknown): x is string => typeof x === "string" && LEASE_NAME_RE.test(x);

const MAX_FILE_NAME = 255;

const MAX_FILE_MIME = 127;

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

function wellFormedPiece(x: unknown, size: number): x is FilePiece {
  if (!x || typeof x !== "object") return false;
  const p = x as Record<string, unknown>;
  return typeof p.id === "string" && BLOB_ID_RE.test(p.id) && typeof p.key === "string" && /^[A-Za-z0-9_-]{43}$/.test(p.key) && p.size === size;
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

export function wellFormedHandoff(x: unknown): x is Handoff {
  if (!x || typeof x !== "object") return false;
  const h = x as Record<string, unknown>;
  return handoffUrl(h.url) && str(h.vendor, HANDOFF_MAX_VENDOR) && time(h.expiresAt) && (h.mode === undefined || h.mode === "tab" || h.mode === "full");
}

export const wellFormedHolds = (x: unknown): x is number[] => Array.isArray(x) && x.length > 0 && x.length <= MAX_HOLDS && x.every((y) => Number.isSafeInteger(y) && y > 0);
const STEP_ITEMS_MAX = 20;
const STEP_LINKS_MAX = 10;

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

const UNARMED_WHY_MAX = 300;

export function readUnarmed(x: unknown): Unarmed | null {
  if (!x || typeof x !== "object") return null;
  const since = "since" in x ? x.since : null;
  const why = "why" in x ? x.why : null;
  return typeof since === "number" && Number.isFinite(since) && since > 0 && typeof why === "string" && why && why.length <= UNARMED_WHY_MAX ? { since, why } : null;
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
        opt(e.v, (x): x is number => n(x) && x > 0) &&
        (e.verdict !== "back" || (typeof e.note === "string" && e.note.trim().length > 0))
      );
    case "devices":
      return isDeviceLinks(e.links) && opt(e.branches, isDeviceBranches) && opt(e.keep, isDeviceKeep);
    default:
      return null;
  }
}

function wellFormedBlockRef(x: unknown): x is DocBlockRef {
  const b = x as Partial<DocBlockRef> | null;
  return !!b && typeof b.th === "string" && DOC_THREAD_RE.test(b.th) && typeof b.id === "string" && DOC_THREAD_RE.test(b.id);
}

type Clause = readonly [why: string, ok: (m: Record<string, unknown>) => boolean];

const replied = (m: Record<string, unknown>): boolean => m.kind !== "event" && Array.isArray(m.re) && m.re.length > 0;

const STEP_WHY = "a step needs what it holds, why, why a person must do it, and at least one instruction, command or https link; it has no decision kind, options or browser handoff";

const EVENT_CLAUSE: Clause = ["its event is malformed", (m) => m.ev === undefined || wellFormedEvent(m.ev) || wellFormedNewer(m.ev)];

const within = (x: unknown, levels: number): boolean => !x || typeof x !== "object" || (levels > 0 && Object.values(x).every((v) => within(v, levels - 1)));

const PAYLOAD: readonly Clause[] = [
  ["it is nested too deeply", (m) => within(m, MAX_DEPTH)],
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
