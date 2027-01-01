import { asKept, DELETED } from "@kiwi/core/as-kept.ts";
import { choiceIn } from "@kiwi/core/checks.ts";
import { received } from "@kiwi/core/client/history.ts";
import { inlineText } from "@kiwi/core/names.ts";
import { asSent, wellFormed } from "@kiwi/core/protocol-checks.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { ChannelState, FoldBase } from "@kiwi/core/state.ts";
import { askHeadOf } from "@kiwi/core/state/asks.ts";
import { DUTY_SAID_MAX } from "@kiwi/core/state/duty-notes.ts";

type Changes = Pick<ChannelState, "edits" | "deleted">;

const isChanged = (state: Changes, seq: number): boolean => state.deleted.has(seq) || state.edits.has(seq);

export const changesIn = (state: Changes): string => JSON.stringify([[...state.deleted.keys()], [...state.edits].map(([seq, edit]) => [seq, edit.seq])]);

export const DELETION = 0;

export const NO_CHANGES = changesIn({ edits: new Map(), deleted: new Map() });

export function asShown(m: Message, state: Changes): Message {
  if (state.deleted.has(m.seq)) return { ...asKept(m, state), body: "" };
  const edit = state.edits.get(m.seq);
  return edit ? { ...m, body: edit.body } : m;
}

export function choicesIn(messages: readonly Message[], base: Pick<FoldBase, "asks" | "stepQuestions" | "checks"> | null): (seq: number) => readonly string[] {
  const known = new Map<number, readonly string[]>();
  for (const ask of [...(base?.stepQuestions ?? []), ...(base?.checks ?? []), ...(base?.asks ?? []), ...messages]) if (ask.choices?.length) known.set(ask.seq, ask.choices);
  return (seq) => known.get(seq) ?? [];
}

export function withoutOldWords(m: Message, state: Changes, choicesOf: (seq: number) => readonly string[]): Message | null {
  if (m.ev?.op === "msg.edit") {
    const { seq } = m.ev;
    const stands = !state.deleted.has(seq) && (state.edits.get(seq)?.seq ?? 0) <= m.seq;
    return stands ? null : { ...m, ev: { ...m.ev, body: DELETED } };
  }
  if (!isChanged(state, m.seq)) return null;
  const answered = (m.re ?? []).map(choicesOf).map((choices) => ({ choices, chose: choiceIn(m.body, choices) }));
  const decidesTheSame = (body: string): boolean => answered.every(({ choices, chose }) => choiceIn(body, choices) === chose);
  const now = state.edits.get(m.seq)?.body ?? "";
  const mark = m.body.trim().charAt(0);
  return { ...asKept(m, state), body: [now, "", ...answered.flatMap(({ chose }) => chose ?? []), mark].find(decidesTheSame) ?? "" };
}

export function baseWithoutOldWords(base: FoldBase, state: Changes): FoldBase {
  const now = (seq: number): string => state.edits.get(seq)?.body ?? DELETED;
  return {
    ...base,
    edits: base.edits.filter(([seq, edit]) => state.edits.get(seq)?.seq === edit.seq),
    ...(base.askHeads
      ? { askHeads: base.askHeads.map((h) => (h.words !== undefined && isChanged(state, h.id) ? { ...h, words: askHeadOf({ seq: h.id, from: h.by, body: now(h.id) }, "", 0, undefined).words } : h)) }
      : {}),
    ...(base.offDuty
      ? { offDuty: { ...base.offDuty, notes: base.offDuty.notes.map((n) => (n.kind === "answer" && isChanged(state, n.seq) ? { ...n, said: inlineText(now(n.seq), DUTY_SAID_MAX) } : n)) } }
      : {}),
  };
}

export function keptWords(messages: readonly Message[]): object[] {
  return messages.map((m) => ({ ...asSent(m) }));
}

function keptWord(x: unknown): Message | null {
  if (!x || typeof x !== "object") return null;
  const { seq, rts, rocc, sigOk, sealed, ...sent } = x as Record<string, unknown>;
  if (!Number.isSafeInteger(seq) || !wellFormed(sent)) return null;
  const m = received(sent, Number(seq), typeof rts === "number" ? rts : undefined, sigOk === true, typeof rocc === "string" ? rocc : undefined);
  if (sealed === undefined) return m;
  if (!sealed || typeof sealed !== "object" || !("room" in sealed) || !("n" in sealed)) return null;
  const { room, n } = sealed;
  return typeof room === "string" && typeof n === "number" ? { ...m, room, sealed: { room, n } } : null;
}

export function readWords(x: unknown): Message[] | null {
  if (x === undefined) return [];
  if (!Array.isArray(x)) return null;
  const words = x.flatMap((w) => keptWord(w) ?? []);
  return words.length === x.length ? words : null;
}
