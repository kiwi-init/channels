import { asKept, DELETED } from "@kiwi/core/as-kept.ts";
import { choiceIn } from "@kiwi/core/checks.ts";
import { received } from "@kiwi/core/client/history.ts";
import { asSent, wellFormed } from "@kiwi/core/protocol-checks.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { ChannelState, FoldBase } from "@kiwi/core/state.ts";

type Changes = Pick<ChannelState, "edits" | "deleted">;

export const isChanged = (state: Changes, seq: number): boolean => state.deleted.has(seq) || state.edits.has(seq);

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
  const choices = (m.re ?? []).map(choicesOf);
  const picked = (body: string): string | undefined => choices.flatMap((c) => choiceIn(body, c) ?? [])[0];
  const now = state.edits.get(m.seq)?.body ?? DELETED;
  return { ...asKept(m, state), body: picked(m.body) ?? (picked(now) === undefined ? now : DELETED) };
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
