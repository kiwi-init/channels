import type { ImageAttachment } from "./protocol.ts";

export const TURN_PROOF = "kiwi.turn.v1";
export const TURN_PERSON = "kiwi.turn.person.v1";
export const TURN_APP = "kiwi.app.v1";

const CODES = ["not_proved", "not_allowed", "not_lead", "not_hosted", "not_here", "not_owner", "harness_cant", "not_local", "id_reused", "too_late", "bad_image", "not_saved"] as const;
export type TurnCode = (typeof CODES)[number];

export type TurnReach = { takes: true; images: boolean; midTurn: "joins" | "after" } | { takes: false; code: TurnCode | null; why: string };

export type TurnCopy = { state: "waiting"; why?: string } | { state: "published"; seq: number } | { state: "refused"; why?: string } | { state: "unknown"; why?: string } | { state: "none" };

export interface TurnPayload {
  id: string;
  from: string;
  body: string;
  to?: string[];
  re?: number[];
  reIds?: string[];
  imgs?: ImageAttachment[];
}

interface TurnReply {
  id: string;
  body: string;
  at: number;
  answers: string[];
  copy: TurnCopy;
}

export interface LeadTurn {
  id: string;
  at: number;
  payload: TurnPayload;
  session: "waiting" | "given" | "answered" | "failed" | "withdrawn";
  why?: string;
  copy: TurnCopy;
  reply: TurnReply | null;
}

export interface TurnAsk {
  room: string;
  agent: string;
  agentPk: string;
  on?: string;
}

export interface TurnSend extends TurnAsk {
  id: string;
  body: string;
  to?: string[];
  re?: number[];
  reIds?: string[];
  images?: { name: string; mime: string; data: string }[];
}

export type TurnRefusal = { refused: TurnCode | null; why: string };
export type TurnAnswer = { turn: LeadTurn } | TurnRefusal;
export type TurnsAnswer = { same: true; seen: string } | { same?: false; turns: LeadTurn[]; seen: string | null } | TurnRefusal;

type Raw = Record<string, unknown>;

const raw = (v: unknown): Raw | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : null);
const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const words = (v: unknown): { why?: string } => {
  const why = text(v);
  return why ? { why } : {};
};

export const turnCode = (v: unknown): TurnCode | null => CODES.find((c) => c === v) ?? null;

export function readTurnReach(v: unknown): TurnReach {
  const r = raw(v);
  if (r?.["takes"] === true) return { takes: true, images: r["images"] === true, midTurn: r["midTurn"] === "joins" ? "joins" : "after" };
  return { takes: false, code: turnCode(r?.["code"]), why: text(r?.["why"]) ?? "" };
}

function copyOf(v: unknown): TurnCopy {
  const r = raw(v);
  const state = text(v) ?? text(r?.["state"]);
  switch (state) {
    case "published":
      return whole(r?.["seq"]) ? { state, seq: r["seq"] } : { state: "unknown" };
    case "waiting":
    case "refused":
    case "unknown":
      return { state, ...words(r?.["why"]) };
    case "none":
      return { state };
    default:
      return { state: "unknown" };
  }
}

export function turnPayload(v: unknown): TurnPayload | null {
  const r = raw(v);
  const [id, from] = [text(r?.["id"]), text(r?.["from"])];
  if (!r || !id || !from || typeof r["body"] !== "string") return null;
  const [to, reIds] = [texts(r["to"]), texts(r["reIds"])];
  const re = Array.isArray(r["re"]) ? r["re"].filter(whole) : [];
  const imgs = Array.isArray(r["imgs"]) ? (r["imgs"] as ImageAttachment[]) : [];
  return { ...r, id, from, body: r["body"], ...(to.length ? { to } : {}), ...(re.length ? { re } : {}), ...(reIds.length ? { reIds } : {}), ...(imgs.length ? { imgs } : {}) };
}

function replyOf(v: unknown): TurnReply | null {
  const r = raw(v);
  const id = text(r?.["id"]);
  if (!r || !id || typeof r["body"] !== "string" || typeof r["at"] !== "number") return null;
  return { id, body: r["body"], at: r["at"], answers: texts(r["answers"]), copy: copyOf(r["copy"]) };
}

export function readTurn(v: unknown): LeadTurn | null {
  const r = raw(v);
  const payload = turnPayload(r?.["payload"]);
  if (!r || !payload || typeof r["at"] !== "number") return null;
  const state = raw(r["session"]);
  const session = text(r["session"]) ?? text(state?.["state"]);
  if (session !== "waiting" && session !== "given" && session !== "answered" && session !== "failed" && session !== "withdrawn") return null;
  return { id: payload.id, at: r["at"], payload, session, ...words(r["why"] ?? state?.["why"]), copy: copyOf(r["copy"]), reply: replyOf(r["reply"]) };
}

export function readTurns(v: unknown): TurnsAnswer {
  const r = raw(v);
  const seen = text(r?.["seen"]);
  if (r?.["same"] === true && seen) return { same: true, seen };
  return { turns: Array.isArray(r?.["turns"]) ? r["turns"].flatMap((x) => readTurn(x) ?? []) : [], seen: seen ?? null };
}

export function turnAsk(v: unknown): TurnAsk | null {
  const r = raw(v);
  const [room, agent, agentPk, on] = [text(r?.["room"]), text(r?.["agent"]), text(r?.["agentPk"]), text(r?.["on"])];
  return room && agent && agentPk ? { room, agent, agentPk, ...(on ? { on } : {}) } : null;
}

export function turnSend(v: unknown): TurnSend | null {
  const r = raw(v);
  const ask = turnAsk(v);
  const id = text(r?.["id"]);
  if (!r || !ask || !id || typeof r["body"] !== "string") return null;
  const [to, reIds] = [texts(r["to"]), texts(r["reIds"])];
  const re = Array.isArray(r["re"]) ? r["re"].filter(whole) : [];
  const images = (Array.isArray(r["images"]) ? r["images"] : []).flatMap((x) => {
    const i = raw(x);
    const [name, mime, data] = [text(i?.["name"]), text(i?.["mime"]), text(i?.["data"])];
    return name && mime && data ? [{ name, mime, data }] : [];
  });
  return { ...ask, id, body: r["body"], ...(to.length ? { to } : {}), ...(re.length ? { re } : {}), ...(reIds.length ? { reIds } : {}), ...(images.length ? { images } : {}) };
}
