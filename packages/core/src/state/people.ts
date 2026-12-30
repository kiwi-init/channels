import type { Frozen } from "./types.ts";
import type { Color, Message } from "../protocol.ts";
import { canPost } from "../scopes.ts";
import type { ChannelState, LeadAsk, LeadOwned, Member } from "./types.ts";
import { personOf, rootOf } from "../room-rules.ts";

export const isPerson = (m: { kind?: string; owner?: boolean }) => m.kind === "human" || !!m.owner;

type Seat = Pick<Member, "name" | "kind" | "owner" | "sponsor">;

const authorRoot = (m: Seat): string => (isPerson(m) ? `person:${m.sponsor?.user ?? m.name}` : `seat:${m.name}`);

export const sameAuthor = (author: Seat | undefined, editor: Seat | undefined): boolean => !!author && !!editor && authorRoot(author) === authorRoot(editor);

export function humanOf(state: Pick<ChannelState, "members">, name: string): string | null {
  const m = state.members.get(name);
  if (!m || isPerson(m) || !m.sponsor) return null;
  const seats = [...state.members.values()];
  const theirs = seats.filter((x) => x.active && isPerson(x) && personOf(x, seats) === `person:${m.sponsor!.user}`);
  return (theirs.find((x) => rootOf(x.name, state.members) === x.name) ?? theirs[0])?.name ?? null;
}

export function seatsOf(state: Pick<ChannelState, "members">, person: string): string[] {
  return [...state.members.values()].filter((x) => x.active && isPerson(x) && rootOf(x.name, state.members) === person).map((x) => x.name);
}

export function escalationTargets(state: Pick<ChannelState, "members">, agent: string): string[] {
  const human = humanOf(state, agent);
  const owner = ownerOf(state);
  const rooted = (name: string | null) => (name ? seatsOf(state, rootOf(name, state.members)) : []);
  return [...new Set([...rooted(human), ...rooted(owner)])];
}

export function sponsorsAgent(members: ReadonlyMap<string, Pick<Member, "name" | "pk" | "kind" | "owner" | "active" | "sponsor">>, by: string, agent: string): boolean {
  const seat = members.get(by);
  const target = members.get(agent);
  if (!seat || !target || !isPerson(seat) || isPerson(target) || !target.sponsor?.user) return false;
  return personOf(seat, [...members.values()]) === `person:${target.sponsor.user}`;
}

export function ownSeat(members: ReadonlyMap<string, Pick<Member, "name" | "pk" | "kind" | "owner" | "active" | "sponsor">>, by: string, seat: string): boolean {
  const signer = members.get(by);
  const target = members.get(seat);
  if (!signer || !target || signer === target || !isPerson(signer) || !isPerson(target) || target.owner) return false;
  const seats = [...members.values()];
  const mine = personOf(signer, seats);
  return mine.startsWith("person:") && personOf(target, seats) === mine;
}

export function answersDecisions(members: ReadonlyMap<string, Pick<Member, "active" | "answersDecisions">>, name: string): boolean {
  const m = members.get(name);
  return !!m?.active && !!m.answersDecisions;
}

export function fullyTrusted(m: Frozen<Pick<Member, "kind" | "owner" | "active" | "scopes" | "addsAgents" | "answersDecisions" | "managesAgents"> | undefined>): boolean {
  return !!m && m.kind === "human" && !m.owner && m.active && canPost(m.scopes) && !!m.addsAgents && !!m.answersDecisions && !!m.managesAgents;
}

export function trustedOf(state: Pick<ChannelState, "members">): string[] {
  return [...state.members.values()].filter(fullyTrusted).map((x) => x.name);
}

interface AskShape {
  from: string;
  to: readonly string[];
  esc: boolean;
  plain: boolean;
}

function answersShape(members: ReadonlyMap<string, Pick<Member, "active" | "answersDecisions">>, ask: AskShape, name: string): boolean {
  return ask.esc ? ask.to.includes(name) || (ask.plain && answersDecisions(members, name)) : name !== ask.from;
}

export function answersAsk(members: ReadonlyMap<string, Pick<Member, "active" | "answersDecisions">>, m: Frozen<Pick<Message, "from" | "esc" | "to" | "handoff" | "step">>, name: string): boolean {
  return answersShape(members, { from: m.from, to: m.to ?? [], esc: !!m.esc, plain: !m.handoff && !m.step }, name);
}

export function answersLeadAsk(members: ReadonlyMap<string, Pick<Member, "active" | "owner" | "answersDecisions">>, ask: Pick<LeadAsk, "plain">, lead: string | null, name: string): boolean {
  return name === lead || !!(members.get(name)?.owner && members.get(name)?.active) || (ask.plain && answersDecisions(members, name));
}

export function answersLeadOwned(members: ReadonlyMap<string, Pick<Member, "active" | "answersDecisions">>, ask: Pick<LeadOwned, "author" | "to" | "esc" | "plain">, name: string): boolean {
  return answersShape(members, { from: ask.author, to: ask.to, esc: ask.esc, plain: ask.plain }, name);
}

export function decidersOf(state: Pick<ChannelState, "members">, m: Pick<Message, "esc" | "to" | "handoff" | "permission" | "step">): string[] {
  if (!m.esc || m.handoff || m.permission || m.step) return [];
  return [...state.members.values()].filter((x) => answersDecisions(state.members, x.name) && !m.to?.includes(x.name)).map((x) => x.name);
}

export function ownerOf(state: Pick<ChannelState, "members">): string | null {
  return [...state.members.values()].find((x) => x.owner && x.active)?.name ?? null;
}

export function colorOf(state: ChannelState, name: string): Color | null {
  const m = state.members.get(name);
  if (!m) return null;
  if (isPerson(m) || m.color) return m.color ?? null;
  const person = m.sponsor && [...state.members.values()].find((x) => x.active && isPerson(x) && x.sponsor?.user === m.sponsor!.user);
  return person ? (person.color ?? null) : null;
}

export const LEAD = "lead";
const LEGACY_LEAD = "coordinator";
export const isLeadRole = (role: string | undefined) => {
  const r = role?.trim().toLowerCase();
  return r === LEAD || r === LEGACY_LEAD;
};

export function allowedOnHold(m: Frozen<Pick<Message, "kind" | "to" | "ev">>, isPersonName: (name: string) => boolean): boolean {
  if (m.kind === "event") return m.ev?.op === "hello" || m.ev?.op === "release";
  return !!m.to?.length && !m.to.includes("*") && m.to.every(isPersonName);
}

export const ON_HOLD = "the owner put the channel on hold: agents may only answer people until it's lifted";
export const MAIN_LEAD_ONLY = "only the orchestrator and people post in the orchestrator's chat: write in your task's thread, or a DM";
export const mainChatReplyRefusal = (asker: string | null): string =>
  `only the orchestrator and people post in the orchestrator's chat, so nothing was sent: answer in the task's thread (kiwi send --to T7 "…") or write to ${asker === null ? "the one it's for" : `@${asker}`} directly (kiwi send --to @${asker ?? "name"} "…")`;
